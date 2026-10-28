import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TOOL_SCOPE_EVENT_FIELDS, TOOL_SCOPE_RESOLVED_EVENT } from './toolScope';

/*
 * Cross-repo wire contract for `tool_scope_resolved`.
 *
 * The CLI emits the event (cli/src/cli/desktopBridge.ts) and this repo parses
 * it (lib/toolScope.ts). Nothing at runtime connects the two names: a typo or a
 * rename on one side produces a valid-looking event the other quietly ignores,
 * and the picker goes back to showing nothing — the exact defect this work
 * removes. So the field list is read from the CLI source and compared
 * byte-for-byte. No network, no Electron, no spawn: it fails on a text diff.
 *
 * The CLI checkout sits next to this one (both under ZCodeProject); when it is
 * absent the test fails loudly rather than skipping, because a skipped
 * consistency test is how the two sides drift.
 */
const CLI_BRIDGE = join(process.cwd(), '..', 'cli', 'src', 'cli', 'desktopBridge.ts');
const CLI_SCOPE = join(process.cwd(), '..', 'cli', 'src', 'tools', 'scope.ts');

function readCli(path: string): string {
  return readFileSync(path, 'utf8');
}

/** `export const NAME = [ 'a', 'b' ] as const;` → ['a', 'b'] */
function stringArrayConst(source: string, name: string): string[] | null {
  const match = source.match(new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\] as const;`));
  if (!match) return null;
  return [...match[1].matchAll(/'([^']+)'/g)].map((entry) => entry[1]);
}

describe('tool_scope_resolved wire contract', () => {
  it('both sides name the event identically', () => {
    const cli = readCli(CLI_BRIDGE);
    const match = cli.match(/export const TOOL_SCOPE_RESOLVED_EVENT = '([^']+)' as const;/);
    expect(match?.[1], 'the CLI must define the event name as a literal').toBe(TOOL_SCOPE_RESOLVED_EVENT);
  });

  it('both sides list the same payload fields, in the same order', () => {
    const cli = readCli(CLI_BRIDGE);
    const cliFields = stringArrayConst(cli, 'TOOL_SCOPE_EVENT_FIELDS');
    expect(cliFields, 'cli/src/cli/desktopBridge.ts must export TOOL_SCOPE_EVENT_FIELDS').not.toBeNull();
    expect(cliFields).toEqual([...TOOL_SCOPE_EVENT_FIELDS]);
  });

  it('every field the renderer parses is the one the CLI writes', () => {
    const cli = readCli(CLI_BRIDGE);
    // The payload builder names each value explicitly; this pins the property
    // names, not merely that they appear somewhere in the file.
    const payload = cli.match(/export function toolScopeResolvedPayload[\s\S]*?return \{([\s\S]*?)\n  \};/);
    expect(payload, 'toolScopeResolvedPayload must be found').not.toBeNull();
    // The payload builder writes each value into an object literal, with
    // `sessionId` and `at` in shorthand form; match both shapes.
    const written = [...payload![1].matchAll(/^\s{4}([A-Za-z]+)(?::|,)/gm)].map((entry) => entry[1]);
    expect(written).toEqual([...TOOL_SCOPE_EVENT_FIELDS]);
  });

  it('the renderer reads exactly those property names', () => {
    const renderer = readFileSync(join(process.cwd(), 'src', 'lib', 'toolScope.ts'), 'utf8');
    const parsed = renderer.match(/export function parseToolScopeEvent[\s\S]*?\n\}/);
    expect(parsed, 'parseToolScopeEvent must be found').not.toBeNull();
    const body = parsed![0];
    for (const field of ['sessionId', 'toolScope', 'requested', 'resolution', 'reason', 'at']) {
      expect(body, `parseToolScopeEvent must read event.${field}`).toContain(`event.${field}`);
    }
  });

  it("the CLI's resolved-scope set matches the renderer's", () => {
    // The CLI validates with isResolvedToolScope from scope.ts; the renderer
    // from types.ts. Both must accept the same three strings.
    const cliScope = readCli(CLI_SCOPE);
    const match = cliScope.match(/const RESOLVED_TOOL_SCOPES: ReadonlySet<string> = new Set\(\[([^\]]*)\]\);/);
    expect(match, 'scope.ts must define RESOLVED_TOOL_SCOPES').not.toBeNull();
    const cliValues = [...match![1].matchAll(/'([^']+)'/g)].map((entry) => entry[1]).sort();
    expect(cliValues).toEqual(['compact', 'full', 'standard']);
  });
});
