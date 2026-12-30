import os from 'node:os';
import { join } from 'node:path';
import { configuration } from '@/configuration';
import { projectPath } from '@/projectPath';
import { logger } from '@/ui/logger';
import { readTrustedStudioOrigin } from './setupTokenBindingProof';
import { BrowserBridge } from './browserBridge';
import { BrowserLocalSetup, shouldEnableBrowserLocalSetup } from './browserLocalSetup';
import { fetchBrowserExtensionScope } from './browserExtensionScope';
import { writeBrowserBridgeOwnerHome } from './browserBridgeOwner';
import { readBrowserSetupPolicy, writeBrowserSetupPolicy, localBrowserExtensionMetadata } from './browserLocalSetupStore';
import { BrowserSessionBrokerClient } from './browserSessionBrokerContract';
import { startBrowserBridgeServer, retryBrowserBridgeServer, DEFAULT_BROWSER_BRIDGE_PORT, resolveBrowserBridgeHost } from './browserBridgeServer';
import { readOrCreateBrowserBridgeToken } from './browserBridgeToken';
import { prepareBrowserNativeMessaging, registerBrowserNativeHost } from './browserNativeHostRegistration';
import { resolveExtensionDir, resolveExtensionId } from '@/commands/browser';

/** Own the Chrome listener, pairing service and native registration for one daemon. */
export async function startBrowserBridgeRuntime({ machineId, getToken, standaloneWindows }: {
    machineId: string; getToken: () => string; standaloneWindows: boolean
}) {
    // Prepare/migrate the token before exposing the helper manifest. Chrome
    // can launch the helper as soon as the manifest exists, and must not race
    // legacy-token migration by creating a different machine-wide token.
    const nativeMessagingHelperPath = join(projectPath(), 'bin', 'happy-browser-native-host.mjs');
    const nativeMessaging = await prepareBrowserNativeMessaging({
      readToken: () => readOrCreateBrowserBridgeToken(configuration.browserBridgeTokenFile, {
        migrateFrom: configuration.legacyBrowserBridgeTokenFile
      }),
      registerHost: () => registerBrowserNativeHost({
        platform: process.platform,
        homeDir: os.homedir(),
        extensionId: resolveExtensionId(resolveExtensionDir()),
        helperPath: nativeMessagingHelperPath,
      }),
      // Browser control can still be paired manually through `happy browser`.
      // A registration failure must not take the whole daemon down.
      onRegistrationError: (err) => logger.debug(`[DAEMON RUN] Browser Native Messaging host registration failed: ${err instanceof Error ? err.message : String(err)}`),
    });
    if (nativeMessaging.manifestPath) {
      logger.debug(`[DAEMON RUN] Browser Native Messaging host registered at ${nativeMessaging.manifestPath}`);
    }

    // Chrome extension bridge (specs/chrome-extension-bridge/). Listens on a
    // fixed loopback port because the extension cannot read daemon.state.json
    // to discover an ephemeral one. A bind failure (port taken) must not take
    // the daemon down — browser control is unavailable until the port is released, then retried.
    const browserSessionBroker = !standaloneWindows && process.env.HAPPY_BROWSER_BROKER_SOCKET
      ? new BrowserSessionBrokerClient(process.env.HAPPY_BROWSER_BROKER_SOCKET)
      : null;
    const browserSetupPolicyFile = join(configuration.happyHomeDir, 'browser-local-setup.v1.json');
    const browserSetupPolicy = await readBrowserSetupPolicy(browserSetupPolicyFile).catch(() => {
      logger.warn(`[DAEMON RUN] BROWSER_SETUP_POLICY_CORRUPT: ${browserSetupPolicyFile} could not be read; browser bridge disabled until it is repaired or removed`);
      return null;
    });
    const browserBridge = new BrowserBridge({
      authToken: nativeMessaging.token,
      setupPolicy: browserSetupPolicy ?? {},
      ...(browserSessionBroker ? {
        onViewerActivity: (viewerKey: string) => {
          void browserSessionBroker.request({ op: 'touch', viewerKey }).then((response) => {
            if (!response.ok) logger.debug(`[DAEMON RUN] Browser bridge activity touch failed: ${response.code}`);
          }).catch((error) => {
            logger.debug(`[DAEMON RUN] Browser bridge activity touch failed: ${error instanceof Error ? error.message : String(error)}`);
          });
        },
      } : {}),
    });
    // Offered only while this daemon owns the bridge port: another daemon's extension connection
    // could otherwise complete a pairing this daemon reports and revokes.
    let browserLocalSetup = shouldEnableBrowserLocalSetup({
      policy: browserSetupPolicy,
      host: resolveBrowserBridgeHost(process.env),
    })
      ? new BrowserLocalSetup({
        bridge: browserBridge, readToken: async () => nativeMessaging.token,
        port: DEFAULT_BROWSER_BRIDGE_PORT, extension: localBrowserExtensionMetadata,
        persistPolicy: policy => writeBrowserSetupPolicy(browserSetupPolicyFile, policy),
        extensionScope: (signal, projectCaller) => fetchBrowserExtensionScope({
          origin: readTrustedStudioOrigin(process.env), machineId, token: getToken(), signal, projectCaller,
        }),
        settingsScope: async (token, studioOrigin, signal) => {
          const origin = readTrustedStudioOrigin(process.env);
          if (studioOrigin !== origin) throw new Error('SCOPE_UNAVAILABLE');
          return (await fetchBrowserExtensionScope({ origin, machineId, token, signal })).viewerKey;
        },
      }) : undefined;
    let stopBrowserBridge: () => Promise<void> = async () => {};
    // Chrome's native host finds this daemon through this record when its home is not a documented one.
    const recordBrowserBridgeOwner = () => writeBrowserBridgeOwnerHome(os.homedir(), configuration.happyHomeDir)
      .catch(error => logger.warn(`[DAEMON RUN] Browser bridge owner not recorded; extension connection may not find this daemon: ${error instanceof Error ? error.message : String(error)}`));
    try {
      if (browserSetupPolicy !== null) {
        const bridgeHost = resolveBrowserBridgeHost(process.env);
        const setupCandidate = browserLocalSetup;
        const bridgeServer = await startBrowserBridgeServer({
          bridge: browserBridge,
          port: DEFAULT_BROWSER_BRIDGE_PORT,
          host: bridgeHost
          ,consumeSetup: setupCandidate ? id => setupCandidate.consume(id) : undefined
        });
        stopBrowserBridge = bridgeServer.stop;
        if (setupCandidate) await recordBrowserBridgeOwner();
        if (bridgeHost !== '127.0.0.1') {
          logger.debug(`[DAEMON RUN] Browser bridge bound to ${bridgeHost} (HAPPY_BROWSER_BRIDGE_HOST) — not loopback-only`);
        }
      }
    } catch (err) {
      logger.debug(`[DAEMON RUN] Browser bridge failed to start on ${DEFAULT_BROWSER_BRIDGE_PORT}: ${err instanceof Error ? err.message : String(err)}`);
      // Local setup follows port ownership: its routes refuse while another process holds the port
      // and open once this daemon takes it over, so an owner that lost the port across a restart gets it back.
      if ((err as NodeJS.ErrnoException)?.code === 'EADDRINUSE') {
        const setupCandidate = browserLocalSetup;
        stopBrowserBridge = retryBrowserBridgeServer({
          bridge: browserBridge, port: DEFAULT_BROWSER_BRIDGE_PORT, host: resolveBrowserBridgeHost(process.env),
          consumeSetup: setupCandidate ? id => setupCandidate.consume(id) : undefined,
          onListening: setupCandidate ? recordBrowserBridgeOwner : undefined,
        }).stop;
      } else {
        browserLocalSetup = undefined;
      }
    }

    return { browserBridge, browserLocalSetup, stopBrowserBridge };
}
