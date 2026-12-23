import { describe, it, expect } from 'vitest';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { defineInboxSendHandler, type InboxSendConnection } from '../src/index';

// sprigr-app-kit#318: a send that went but whose provider answer was lost
// returns { outcome: 'write_applied_unconfirmed', write_applied: true, note }.
// The platform reads that shape (sprigr-team#16124), so the SDK type has to
// accept it, and accept nothing looser.

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = join(TESTS_DIR, '..');

const HEADER = `import { defineInboxSendHandler, type InboxSendConnection, type InboxSendV1Result } from '../src/inbox';\n`;

const CASES: Record<string, string> = {
  handlerReturnsUnconfirmed: `${HEADER}
defineInboxSendHandler<unknown, InboxSendConnection>({
  connectionForSourceId: async () => null,
  connectionForActor: async () => null,
  send: async () => ({
    outcome: 'write_applied_unconfirmed',
    write_applied: true,
    note: 'The provider took the mail but its answer was lost. Check the Sent folder before sending again.',
  }),
});
`,
  annotatedUnconfirmed: `${HEADER}
export const r: InboxSendV1Result = { outcome: 'write_applied_unconfirmed', write_applied: true, note: 'n' };
`,
  otherOutcome: `${HEADER}
export const r: InboxSendV1Result = { outcome: 'something_else', write_applied: true, note: 'n' };
`,
  writeAppliedFalse: `${HEADER}
export const r: InboxSendV1Result = { outcome: 'write_applied_unconfirmed', write_applied: false, note: 'n' };
`,
  handlerWriteAppliedFalse: `${HEADER}
defineInboxSendHandler<unknown, InboxSendConnection>({
  connectionForSourceId: async () => null,
  connectionForActor: async () => null,
  send: async () => ({ outcome: 'write_applied_unconfirmed', write_applied: false, note: 'n' }),
});
`,
};

/** Type-check every case against the real src/inbox.ts; returns each case's error codes. */
function typeErrors(): Record<string, number[]> {
  const configPath = join(PKG_DIR, 'tsconfig.json');
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    },
  });
  if (!parsed) throw new Error('could not read tsconfig.json');
  const options = { ...parsed.options, noEmit: true, incremental: false };
  const virtual = new Map(Object.entries(CASES).map(([name, text]) => [join(TESTS_DIR, `__318_${name}.ts`), text]));
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, lang, ...rest) => {
    const text = virtual.get(fileName);
    return text !== undefined ? ts.createSourceFile(fileName, text, lang) : getSourceFile(fileName, lang, ...rest);
  };
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (fileName) => virtual.has(fileName) || fileExists(fileName);
  const program = ts.createProgram([...virtual.keys()], options, host);
  const out: Record<string, number[]> = {};
  for (const [name] of Object.entries(CASES)) {
    const sf = program.getSourceFile(join(TESTS_DIR, `__318_${name}.ts`));
    if (!sf) throw new Error(`case ${name} was not compiled`);
    out[name] = [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)].map((d) => d.code);
  }
  return out;
}

describe('InboxSendV1Result: the applied-unconfirmed fields (#318)', () => {
  const errors = typeErrors();

  it('an impl.send that returns outcome, write_applied and note typechecks', () => {
    expect(errors.handlerReturnsUnconfirmed).toEqual([]);
    expect(errors.annotatedUnconfirmed).toEqual([]);
  });

  it("an outcome other than 'write_applied_unconfirmed' does not typecheck", () => {
    expect(errors.otherOutcome).not.toEqual([]);
  });

  it('write_applied: false does not typecheck', () => {
    expect(errors.writeAppliedFalse).not.toEqual([]);
    expect(errors.handlerWriteAppliedFalse).not.toEqual([]);
  });
});

describe('defineInboxSendHandler: the applied-unconfirmed answer passes through (#318)', () => {
  it('returns the send result unchanged inside { ok: true, result }', async () => {
    const answer = {
      outcome: 'write_applied_unconfirmed' as const,
      write_applied: true as const,
      note: 'The provider took the mail but its answer was lost. Check the Sent folder before sending again.',
    };
    const h = defineInboxSendHandler<unknown, InboxSendConnection>({
      connectionForSourceId: async () => null,
      connectionForActor: async (_env, key) => ({ actorKey: key }),
      send: async () => answer,
    });
    const r = await h(
      { contract: 'sprigr.inbox.send/v1', body_text: 'hi', to: [{ email: 'c@y.io' }], actor: { platformUserId: 'alice' } },
      {},
    );
    expect(r).toEqual({ ok: true, result: answer });
    expect((r as { result: unknown }).result).toBe(answer);
  });
});
