/**
 * BYOS 인증 원천 선택이 daemon 에 **실제로 배선됐는지** 본다 (AGENTS §1.13).
 *
 * `sessionEnv.test.ts` 는 순수 함수를 직접 불러 검증한다. 그 함수들을 spawn 경로가
 * 통과시키는지는 검사하지 않는다 — 누가 호출을 지워도 단위 테스트는 전부 통과하고,
 * 선택은 조용히 무시되어 사용자가 고르지 않은 자격으로 세션이 돈다. run.ts 의
 * spawnSession 은 거대한 클로저 안이라 단위로 부를 수 없으므로 소스 배선을 본다.
 */
import { describe, expect, it } from 'vitest'
import { MachineMetadataSchema } from '@/api/types'
import { AI_AUTH_SELECTION_CAPABILITY } from './sessionEnv'
import { initialMachineMetadata } from './run'

async function runSource(file: 'run.ts' | 'ownedSpawnRuntime.ts' | 'aiCredentialRuntime.ts' = 'run.ts'): Promise<string> {
  const { readFile } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  return readFile(fileURLToPath(new URL(file, import.meta.url)), 'utf8')
}

describe('capability 발행', () => {
  it('daemon 메타데이터가 선택 지원을 버전과 함께 광고한다', () => {
    expect(initialMachineMetadata.aiAuthSelection).toEqual({ version: 1 })
  })

  it('메타데이터 스키마가 그 capability 를 통과시킨다', () => {
    const parsed = MachineMetadataSchema.safeParse({
      ...initialMachineMetadata,
      aiAuthSelection: AI_AUTH_SELECTION_CAPABILITY,
    })
    expect(parsed.success).toBe(true)
  })

  it('버전은 닫혀 있다 — 모르는 세대를 아는 척하지 않는다', () => {
    const parsed = MachineMetadataSchema.safeParse({
      ...initialMachineMetadata,
      aiAuthSelection: { version: 2 },
    })
    expect(parsed.success).toBe(false)
  })

  it('capability 는 선택 사항이다 — 없는 메타데이터도 유효하다', () => {
    const { aiAuthSelection: _omitted, ...withoutCapability } = initialMachineMetadata
    expect(MachineMetadataSchema.safeParse(withoutCapability).success).toBe(true)
  })
})

describe('배선 가드: spawn 이 선택을 존중하고 검증하는가', () => {
  it('machine-personal 은 관리 자격이 아니라 runtime 의 개인 로그인 증명으로만 해석된다', async () => {
    const text = await runSource()
    expect(text).toMatch(/preparedMachineLaunch\?\.environment\s*\n?\s*\?\? await resolveManagedAiCredentialEnvironment\(options\.agent, options\.aiAuthSelection\)/)
    // The personal branch returns before any default/shared/organisation resolution.
    const runtime = await runSource('aiCredentialRuntime.ts')
    const personal = runtime.indexOf("if (selection?.kind === 'machine-personal') return serializeLaunch('prepare'")
    expect(personal).toBeGreaterThan(0)
    expect(personal).toBeLessThan(runtime.indexOf('const studio = await sharedStudioChoice()'))
  })

  it('필수 격리 머신에서는 두 spawn 경로 모두 개인 로그인 token 을 sandbox 사용자에게 넘기지 않는다 (DEPLOYMENT S6)', async () => {
    const text = await runSource()
    for (const [selection, env] of [['tmuxSelection', 'tmuxEnv'], ['spawnSelection', 'spawnEnvironment']]) {
      const check = text.indexOf(`const ${selection} = verifyAiAuthSelection(options.aiAuthSelection, ${env});`)
      const refusal = text.indexOf('personalSandboxSeedRefusal(options.aiAuthSelection, resolveSessionSandboxPolicyMode(process.env))', check)
      expect(check).toBeGreaterThan(0)
      // Before the next launch of that path (tmux spawn or the tracked spawn).
      expect(refusal).toBeLessThan(text.indexOf(selection === 'tmuxSelection' ? 'await tmux.spawnInTmux(' : 'return finishSpawn(spawnTrackedHappyProcess({', check))
      expect(refusal).toBeGreaterThan(check)
    }
  })

  it('선택 없는 보호 시작은 credential 없는 기본 env 에서만 private 개인 증명을 wrapper 에 고정한다', async () => {
    const text = await runSource()
    const check = text.indexOf('const spawnSeedRefusal = personalSandboxSeedRefusal(')
    const pin = text.indexOf('protectedDefaultPersonalEligible({ protectedLaunch: !!ownedPiiLaunches.get(options)', check)
    expect(pin).toBeGreaterThan(check)
    expect(text.slice(pin, pin + 700)).toContain('await proveDefaultPersonalLogin(managedAiCredentialEnvironment)')
    expect(text.slice(pin, pin + 700)).toContain('Object.assign(spawnEnvironment, pinProvenPersonal({}, proof))')
    expect(pin).toBeLessThan(text.indexOf('return finishSpawn(spawnTrackedHappyProcess({', pin))
    expect(text).toContain('proveDefaultPersonalLogin = aiCredentialRuntime.proveDefaultPersonal;')
  })

  it('개인 선택 세션의 resume 은 개인 증명을 다시 받고, 최종 env 검증 뒤에만 시작한다', async () => {
    const text = await runSource()
    expect(text).toContain('const personalResume = readPersonalResumeSelection(tracked.agentEnvironment);')
    expect(text).toMatch(/resolveManagedAiCredentialEnvironment\(resumeAgent, resumeBinding\?\.selection \?\? personalResume, resumeBinding\?\.binding\)/)
    const verify = text.indexOf('const personalResumeRefusal = personalResume')
    expect(verify).toBeGreaterThan(text.indexOf('if (!mcpEnvironment.ok) {'))
    expect(text.slice(verify, verify + 400)).toContain('verifyAiAuthSelection(personalResume, mcpEnvironment.environmentVariables).rejection')
    expect(text.slice(verify, verify + 400)).toContain('personalSandboxSeedRefusal(personalResume, resolveSessionSandboxPolicyMode(process.env))')
  })

  it('새 spawn 은 요청 선택을, resume 은 기록된 setup-token 결합을 관리 자격 해석에 넘긴다', async () => {
    const text = await runSource()
    // Resume re-binds exactly the session's own recorded setup-token, never the machine default.
    expect(text).toMatch(/const resumeBinding = readSetupTokenResumeSelection\(tracked\.agentEnvironment\);/)
    // Resolved inside resumeSetupTokenEnvironment, which may move only an account that left this PC (specs/managed-account-session-continuation).
    expect(text).toMatch(/resolveManagedAiCredentialEnvironment\(\s*resumeAgent,\s*resumeBinding\?\.selection \?\? personalResume,\s*resumeBinding\?\.binding,?\s*\)/)
    // A new spawn carries only the selection; the caller comes from the signed grant inside it.
    expect(text).toMatch(/await resolveManagedAiCredentialEnvironment\(options\.agent, options\.aiAuthSelection\)/)
    expect(text).toMatch(/aiCredentialRuntime\.sessionEnvironment\(agent, selection, recorded\)/)
    // The verifier exists only with the daemon's own trusted origin and this machine's id.
    expect(text).toMatch(/readTrustedStudioOrigin\(process\.env\)/)
    expect(text).toMatch(/createSetupTokenBindingVerifier\(\{ origin: trustedStudioOrigin, machineId \}\)/)
  })

  it('routes trusted machine-v2 launch/resume/channel consumers through precreate, reconnect and execution checks', async () => {
    const text = await runSource();
    expect(text).toContain('machineRotationRuntime.prepareLaunch({ ownerAccountId, machineOwnerAccountId');
    expect(text).toContain('ownerApi.getOrCreateSession({ ...input, dataKey: channelSessionKeys.get(options) })');
    expect(text).toContain('preparedMachineLaunch.reconnectEnvironment');
    expect(text).toContain('resumeMachineRuntime.resume(tracked, resumeBinding.binding');
    expect(text).toContain('tmuxEnv.HAPPY_RECONNECT_SESSION_ID ? { resumeTargetSessionId: tmuxEnv.HAPPY_RECONNECT_SESSION_ID }');
    expect(text).toContain('bound.binding.execution.sessionId !== sessionId');
    expect(text).toContain('expected?.resumeTargetSessionId !== sessionId');
    expect(text).toContain('spawnWithSessionKey: async (options, dataKey)');
    expect(text).toContain('channelSessionKeys.set(options, dataKey)');
    expect(text).toContain('(await machineRuntimeFor(binding.companyId)).validateAuthority(binding)');
    expect(text).toContain('pendingMachineStarts.add(preparedMachineSessionId)');
    expect(text).toContain('pendingMachineStarts.has(happySessionId)');
    // aplus Phase 3c — on by default, so a launch machine rotation cannot serve runs the current way instead of failing.
    expect(text).toContain('precreatedSession: !!options.reconnectEnvironment,');
    expect(text).toContain('resolver: machineRotation, scope: sharedMachineScope,');
    // Owned launches already passed prepareLaunch in ownedSpawnRuntime. Only those may skip
    // a second selection/precreate; ordinary/channel launches must still use machineRotationFor.
    expect(text).toMatch(/let preparedMachineLaunch = ownedMachineLaunches\.get\(options\);\s*const machineRotationRuntime = preparedMachineLaunch \? null : await machineRotationFor\(options\);/);
    expect(text).toMatch(/if \(preparedMachineLaunch\) \{\s*preparedMachineSessionId = preparedMachineLaunch\.session\.id;\s*pendingMachineStarts\.add\(preparedMachineSessionId\);/);
    expect(text).toMatch(/preparedMachineLaunch\?\.environment\s*\?\? await resolveManagedAiCredentialEnvironment\(options\.agent, options\.aiAuthSelection\)/);
    expect(text).toContain('if (preparedMachineLaunch) Object.assign(extraEnv, preparedMachineLaunch.reconnectEnvironment);');
    // Review #896 — a channel launch decides once; spawnSession must not decide again and drop the channel data key.
    expect(text).toContain('channelRotationRuntimes.set(options, runtime);');
    expect(text).toContain('const chosen = channelRotationRuntimes.get(options);');
  });

  it('owned precreate carries execution proof and reconnect binding into the same admitted spawn path', async () => {
    const text = await runSource();
    const owned = await runSource('ownedSpawnRuntime.ts');
    // A company-bound recovery must use its original runtime; new launches use the same selector.
    expect(text).toContain('rotation: (options, companyId) => companyId ? machineRuntimeFor(companyId) : machineRotationFor(options),');
    expect(text).toContain('start: (options, launch, pii) => { if (pii) ownedPiiLaunches.set(options, pii); if (launch) ownedMachineLaunches.set(options, launch); return ownedStartGuard.start(options, () => spawnSessionAdmitted(options)); },');
    expect(owned).toMatch(/rotation\.prepareLaunch\(\{ metadata, ownerAccountId: record\.intent\.sessionAccountId,\s*machineOwnerAccountId: record\.intent\.machineAccountId, ownershipPreparation:/);
    expect(owned).toContain('snapshot.executionProof = await input.executionProof(snapshot.body, { encryptionKey: decodeBase64(snapshot.encryptionKey), encryptionVariant: snapshot.encryptionVariant });');
    expect(owned).toContain('...(snapshot.executionProof ? { executionProof: snapshot.executionProof } : {})');
    // Commit must finish the execution claim/commit before the prepared launch can be consumed.
    expect(owned).toContain('flight.resolve(session(record.snapshot!, raw)); await flight.complete;');
    expect(owned).toContain('await complete(record, response.session); return created;');
    expect(owned).toContain('const runtime = await deps.rotation(options(record), company);');
    expect(owned).toContain("if (!runtime) throw new Error('execution-unavailable');");
    expect(owned).toContain("if (!tracked || !binding || !isMachineSetupTokenBinding(binding)) throw new Error('execution-recovery-pending');");
    expect(owned).toContain('const environment = await runtime.resume(tracked, binding);');
    expect(owned).toContain('const launch = await recoverLaunch(record, created);');
    expect(owned).toContain('buildReconnectSessionEnvironment({ sessionId: created.id, encryption: created, serverSnapshot: created, baselineSeq: 0 })');
    expect(owned).toContain('startPrepared.set(record.preparationId, { options: { ...opts, reconnectEnvironment }, launch, pii });');
    expect(owned).toContain('const result = await deps.start(prepared.options, prepared.launch, prepared.pii);');
    // Dispatch evidence is set at both process-launch boundaries, after validation. Without it
    // a lost webhook could be misclassified as a retryable refusal and spawn a duplicate.
    expect(text).toContain('onProcessSubmission: () => ownedStartGuard.submitted(options),');
    expect(text).toContain('if (standaloneWindows) onProcessSubmission?.();');
    expect(text).toContain('if (ownedStartGuard.wasSubmitted(options)) return finishSpawn(Promise.resolve({');
    expect(text).toMatch(/try \{ onProcessSubmission\?\.\(\); return spawnHappyCLI\(/);
  });

  it('두 spawn 경로가 자식에게 건네는 바로 그 env 를 검증한다', async () => {
    const text = await runSource()
    const checks = [...text.matchAll(/verifyAiAuthSelection\(options\.aiAuthSelection, (\w+)\)/g)]
      .map((match) => match[1])
    expect(checks).toEqual(['tmuxEnv', 'spawnEnvironment'])
    // 검증 대상이 최종 env 인지: 두 이름 모두 헬퍼가 만든 값이고 자식에게 그대로 간다.
    expect(text).toMatch(/const tmuxEnv = applyAppliedAiAuthSourceEnv\(/)
    expect(text).toMatch(/const spawnEnvironment = applyAppliedAiAuthSourceEnv\(/)
    expect(text).toMatch(/\}, tmuxEnv, start => launchManagedAiCredentialSession\(managedAiCredentialEnvironment, \(\) => \{\s*ownedStartGuard\.submitted\(options\); return start\(\);\s*\}\)\)/)
    expect(text).toMatch(/env: spawnEnvironment,\s*managedAiCredentialEnvironment,/)
    expect(text).toMatch(/launchManagedAiCredentialSession = aiCredentialRuntime\.launchSession/)
    expect(text).toMatch(/await launchManagedAiCredentialSession\(managedAiCredentialEnvironment,\s*\(\) => \{[^;]*;\s*try \{ onProcessSubmission\?\.\(\); return spawnHappyCLI\(/)
    expect(text).toMatch(/await launchManagedAiCredentialSession\(managedAiCredentialEnvironment, \(\) => prepared\.resume\(\)\)/)
    expect(text).toMatch(/resumeTargetSessionId: happySessionId,\s*managedAiCredentialEnvironment,/)
  })

  it('어긋난 선택이 spawn 을 실제로 멈춘다 — 사유와 함께', async () => {
    const text = await runSource()
    const rejections = [...text.matchAll(
      /if \((\w+)\.rejection\) \{\s*\n\s*return finishSpawn\(Promise\.resolve\(\{\s*\n\s*type: 'error',\s*\n\s*errorMessage: \1\.rejection,/g,
    )]
    expect(rejections).toHaveLength(2)
  })

  it('적용된 원천이 spawn 결과에 실린다', async () => {
    const text = await runSource()
    const passes = [...text.matchAll(/finishSpawn\((?:waitForSessionWebhook|spawnTrackedHappyProcess)\(\{[\s\S]*?\n\s*\}\), (\w+)\.appliedSource\)/g)]
      .map(match => match[1])
    expect(passes).toEqual(['tmuxSelection', 'spawnSelection'])
    // 넘기기만 하고 결과에 안 합치면 값은 조용히 사라진다 — 뮤테이션으로 확인한 구멍.
    expect(text).toMatch(/\.\.\.result,\s*appliedAiAuthSource\s*\}/)
  })
})

describe('setup-token account switch wiring (Saycode specs/claude-setup-token-account-selection)', () => {
  it("hands the switch the runtime's own session environment, recorded binding included", async () => {
    const block = (await runSource()).match(/createSetupTokenAccountSwitch\(\{[\s\S]*?\n {4}\}\);/)?.[0] ?? ''
    // A wrapper that drops the third argument breaks catching a session up to its recorded binding.
    expect(block).toMatch(/sessionEnvironment: aiCredentialRuntime\.sessionEnvironment,/)
  })
})
