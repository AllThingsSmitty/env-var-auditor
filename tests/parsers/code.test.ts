import { describe, it, expect } from 'vitest';
import { parseCodeFiles } from '../../src/parsers/code.js';

const parse = (content: string, path = '/fake/app.ts') =>
  parseCodeFiles([{ path, content }]);

describe('parseCodeFiles — access patterns', () => {
  it('detects member access: process.env.FOO', () => {
    const accesses = parse('const x = process.env.DATABASE_URL;');
    expect(accesses).toHaveLength(1);
    expect(accesses[0]).toMatchObject({ name: 'DATABASE_URL', accessType: 'member' });
  });

  it('detects bracket access with string literal: process.env["FOO"]', () => {
    const accesses = parse('const x = process.env["DATABASE_URL"];');
    expect(accesses[0]).toMatchObject({ name: 'DATABASE_URL', accessType: 'bracket' });
  });

  it('detects bracket access with single-quote string', () => {
    const accesses = parse("const x = process.env['MY_KEY'];");
    expect(accesses[0]).toMatchObject({ name: 'MY_KEY', accessType: 'bracket' });
  });

  it('detects destructuring: const { FOO } = process.env', () => {
    const accesses = parse('const { DATABASE_URL, JWT_SECRET } = process.env;');
    expect(accesses).toHaveLength(2);
    expect(accesses.map((a) => a.name)).toEqual(
      expect.arrayContaining(['DATABASE_URL', 'JWT_SECRET']),
    );
    expect(accesses[0].accessType).toBe('destructure');
  });

  it('detects renamed destructuring: const { FOO: localFoo } = process.env', () => {
    const accesses = parse('const { DATABASE_URL: db } = process.env;');
    expect(accesses[0]).toMatchObject({ name: 'DATABASE_URL', accessType: 'destructure' });
  });

  it('flags dynamic access as unauditable', () => {
    const accesses = parse('const key = "X"; const v = process.env[key];');
    const dynamic = accesses.filter((a) => a.accessType === 'dynamic');
    expect(dynamic).toHaveLength(1);
    expect(dynamic[0].name).toBeNull();
  });

  it('flags plain alias `const env = process.env` as dynamic/unauditable', () => {
    const accesses = parse('const env = process.env;\nconst x = env.DATABASE_URL;');
    // The alias site is flagged; env.DATABASE_URL is NOT separately recorded
    // (it doesn't match the `process` identifier check)
    const dynamic = accesses.filter((a) => a.accessType === 'dynamic');
    expect(dynamic).toHaveLength(1);
    expect(dynamic[0].name).toBeNull();
    // No named access for DATABASE_URL via the alias
    expect(accesses.find((a) => a.name === 'DATABASE_URL')).toBeUndefined();
  });
});

describe('parseCodeFiles — client file detection', () => {
  it('marks files with "use client" directive as client files', () => {
    const accesses = parse(`'use client';\nconst x = process.env.FOO;`);
    expect(accesses[0].isClientFile).toBe(true);
  });

  it('marks files without directive as server files', () => {
    const accesses = parse(`const x = process.env.FOO;`);
    expect(accesses[0].isClientFile).toBe(false);
  });

  it('handles double-quoted use client directive', () => {
    const accesses = parse(`"use client";\nconst x = process.env.FOO;`);
    expect(accesses[0].isClientFile).toBe(true);
  });

  it('does not treat "use server" as a client directive', () => {
    const accesses = parse(`"use server";\nconst x = process.env.FOO;`);
    expect(accesses[0].isClientFile).toBe(false);
  });
});

describe('parseCodeFiles — multi-file', () => {
  it('processes multiple files independently', () => {
    const accesses = parseCodeFiles([
      { path: '/fake/a.ts', content: `const x = process.env.FOO;` },
      { path: '/fake/b.ts', content: `'use client';\nconst y = process.env.BAR;` },
    ]);
    const fooAccess = accesses.find((a) => a.name === 'FOO');
    const barAccess = accesses.find((a) => a.name === 'BAR');
    expect(fooAccess?.isClientFile).toBe(false);
    expect(barAccess?.isClientFile).toBe(true);
  });
});

describe('parseCodeFiles — parser robustness', () => {
  it('recovers simple accesses from a file with an unrecoverable syntax error', () => {
    const accesses = parse('const x = process.env.A + process.env["B"] +');
    expect(accesses.map((a) => [a.name, a.accessType])).toEqual([
      ['A', 'member'],
      ['B', 'bracket'],
    ]);
  });

  it('parses JSX inside a .ts file', () => {
    const accesses = parse('const x = <div>{process.env.NEXT_PUBLIC_A}</div>;');
    expect(accesses[0]).toMatchObject({ name: 'NEXT_PUBLIC_A', accessType: 'member' });
  });

  it('reports 1-based line and 0-based column', () => {
    const accesses = parse('\n\n  const x = process.env.FOO;');
    expect(accesses[0]).toMatchObject({ line: 3, column: 12 });
  });
});
