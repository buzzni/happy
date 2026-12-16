import { spawn } from 'node:child_process';

// One fixed, read-only verifier per daemon. Never accept code or policy via stdin.
// Each request gets a fresh check. A bounded FIFO absorbs bursts without starting more shells.
export function createWindowsAclWorker(script: string) {
  const source = `
while ($null -ne ($request = [Console]::ReadLine())) {
  try {
    $env:SAYCODE_ACL_PATH = $request
    & {
${script}
    } | Out-Null
    [Console]::WriteLine('ok')
  } catch {
    [Console]::WriteLine('denied:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_.Exception.Message)))
  }
}`;
  const encoded = Buffer.from(source, 'utf16le').toString('base64');
  function launch(command: string, env: NodeJS.ProcessEnv) {
    const child = spawn(command, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...env, SAYCODE_ACL_INITIALIZE: '0', SAYCODE_ACL_ARCHIVE_ID: '' },
    });
    type Request = { path: string; timer: NodeJS.Timeout; resolve(): void; reject(error: unknown): void };
    const queue: Request[] = [];
    function sendNext() {
      if (queue.length) child.stdin.write(queue[0]!.path + '\n', 'ascii');
      else timer = setTimeout(close, 60_000).unref();
    }
    let timer: NodeJS.Timeout | undefined;
    let output = '';
    function close(error: unknown = new Error('ACL verifier stopped')) {
      if (active?.child !== child) return;
      active = undefined;
      clearTimeout(timer);
      for (const item of queue.splice(0)) {
        clearTimeout(item.timer);
        item.reject(error);
      }
      child.stdin.destroy();
      child.kill();
    }
    child.on('error', close);
    child.once('exit', () => close());
    child.stdin.on('error', close);
    child.stdout.on('error', close);
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('ascii');
      const pending = queue[0];
      if (!pending || output.length > 32768) return close();
      if (!output.includes('\n')) return;
      const reply = output.replace(/\r?\n$/, '');
      output = '';
      if (reply === 'ok') pending.resolve();
      else if (/^denied:[A-Za-z0-9+/=]*$/.test(reply)) {
        pending.reject({ code: 1, stderr: Buffer.from(reply.slice(7), 'base64').toString('utf8') });
      } else return close();
      clearTimeout(pending.timer);
      queue.shift();
      sendNext();
    });
    return {
      child, close,
      check(path: string, timeout: number) {
        if (queue.length >= 16) return undefined;
        clearTimeout(timer);
        return new Promise<void>((resolve, reject) => {
          const item: Request = { path, resolve, reject, timer: setTimeout(() => {
            if (queue[0] === item) return close({ code: 'ETIMEDOUT' });
            const index = queue.indexOf(item);
            if (index !== -1) queue.splice(index, 1);
            reject({ code: 'ETIMEDOUT' });
          }, timeout) };
          queue.push(item);
          if (queue.length === 1) sendNext();
        });
      },
    };
  }
  let active: ReturnType<typeof launch> | undefined;
  return {
    get pid() { return active?.child.pid; },
    close() { active?.close(); },
    verify(command: string, env: NodeJS.ProcessEnv, timeout: number) {
      active ??= launch(command, env);
      return active.check(env.SAYCODE_ACL_PATH!, timeout);
    },
  };
}
