import { parse } from '@babel/parser';
import type { Node, File } from '@babel/types';
import type { EnvAccess } from '../types.js';

type Access = Omit<EnvAccess, 'file' | 'isClientFile'>;

export function parseCodeFiles(
  files: Array<{ path: string; content: string }>,
): EnvAccess[] {
  const accesses: EnvAccess[] = [];

  for (const { path, content } of files) {
    const file = path.replaceAll('\\', '/');
    const ast = parseSource(path, content);
    if (!ast) {
      accesses.push(...scanUnparseable(file, content));
      continue;
    }

    const clientFile = isClientFile(ast);

    walk(ast.program, null, (node, parent) => {
      for (const access of inspectProcessEnv(node, parent)) {
        accesses.push({ ...access, file, isClientFile: clientFile });
      }
    });
  }

  return accesses;
}

/**
 * Parses with Babel's error recovery on, so a recoverable syntax error does
 * not hide every env access in the file. `.ts` files cannot enable the JSX
 * plugin (`<T>expr` casts conflict with JSX), everything else can. If the
 * first attempt still throws, the other plugin set gets one try.
 */
function parseSource(path: string, content: string): File | null {
  const plainTs = /\.(?:ts|mts|cts)$/i.test(path);
  const attempts: Array<Array<'jsx' | 'typescript'>> = plainTs
    ? [['typescript'], ['typescript', 'jsx']]
    : [['typescript', 'jsx'], ['typescript']];

  for (const plugins of attempts) {
    try {
      return parse(content, {
        sourceType: 'unambiguous',
        plugins,
        errorRecovery: true,
        createParenthesizedExpressions: true,
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
        allowNewTargetOutsideFunction: true,
        allowSuperOutsideMethod: true,
        allowUndeclaredExports: true,
      });
    } catch {
      // try the next plugin set
    }
  }
  return null;
}

/**
 * Best-effort scan for a file Babel could not parse at all (typically one
 * that is mid-edit). Only the simple `process.env.FOO` and
 * `process.env['FOO']` forms are recovered; everything else needs an AST.
 */
function scanUnparseable(file: string, content: string): EnvAccess[] {
  const result: EnvAccess[] = [];
  const pattern = /\bprocess\??\.env(?:\??\.([A-Za-z_$][\w$]*)|\??\.?\[\s*(['"])(.*?)\2\s*\])/g;
  const clientFile = /^\s*(?:\/\/[^\n]*\n\s*)*(['"])use client\1/.test(content);
  content.split('\n').forEach((text, index) => {
    for (const match of text.matchAll(pattern)) {
      result.push({
        name: match[1] ?? match[3],
        accessType: match[1] !== undefined ? 'member' : 'bracket',
        file,
        line: index + 1,
        column: match.index,
        isClientFile: clientFile,
      });
    }
  });
  return result;
}

const SKIPPED_KEYS = new Set([
  'loc',
  'extra',
  'leadingComments',
  'trailingComments',
  'innerComments',
  'errors',
  'tokens',
  'comments',
]);

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && typeof (value as Node).type === 'string';
}

function walk(node: Node, parent: Node | null, visit: (node: Node, parent: Node | null) => void): void {
  visit(node, parent);
  for (const key of Object.keys(node)) {
    if (SKIPPED_KEYS.has(key)) continue;
    const value = (node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const child of value) {
        if (isNode(child)) walk(child, node, visit);
      }
    } else if (isNode(value)) {
      walk(value, node, visit);
    }
  }
}

function position(node: Node): Pick<Access, 'line' | 'column'> {
  // Babel lines are 1-based and columns 0-based, matching EnvAccess.
  return { line: node.loc?.start.line ?? 1, column: node.loc?.start.column ?? 0 };
}

function isMember(node: Node | null): node is Extract<Node, { type: 'MemberExpression' | 'OptionalMemberExpression' }> {
  return node?.type === 'MemberExpression' || node?.type === 'OptionalMemberExpression';
}

function isProcessEnv(node: Node): boolean {
  return (
    isMember(node) &&
    !node.computed &&
    node.object.type === 'Identifier' &&
    node.object.name === 'process' &&
    node.property.type === 'Identifier' &&
    node.property.name === 'env'
  );
}

/** Returns the env accesses implied by `node`, if it is a `process.env` expression. */
function inspectProcessEnv(node: Node, parent: Node | null): Access[] {
  if (!isProcessEnv(node)) return [];

  const dynamicAt = (at: Node): Access[] => [
    { name: null, accessType: 'dynamic', ...position(at) },
  ];

  if (!parent) return dynamicAt(node);

  if (isMember(parent)) {
    if (!parent.computed) {
      // process.env.FOO
      if (parent.property.type === 'Identifier') {
        return [{ name: parent.property.name, accessType: 'member', ...position(parent) }];
      }
      return dynamicAt(node);
    }
    // process.env['FOO'] / process.env[someVar]
    if (parent.object === node && parent.property.type === 'StringLiteral') {
      return [{ name: parent.property.value, accessType: 'bracket', ...position(parent) }];
    }
    return dynamicAt(parent);
  }

  if (parent.type === 'VariableDeclarator' && parent.init === node) {
    if (parent.id.type === 'ObjectPattern') {
      // const { FOO, BAR: bar } = process.env
      const result: Access[] = [];
      for (const element of parent.id.properties) {
        const name = destructuredName(element);
        if (name) result.push({ name, accessType: 'destructure', ...position(element) });
      }
      return result;
    }
    // const env = process.env: later env.FOO accesses cannot be tracked
    // statically, so flag the assignment site itself.
    return dynamicAt(node);
  }

  // Spread, function arg, etc.: cannot tell which vars are accessed.
  return dynamicAt(node);
}

/** `{ FOO: x }` and `{ FOO }` both read env var FOO. */
function destructuredName(
  element: Extract<Node, { type: 'ObjectPattern' }>['properties'][number],
): string | null {
  if (element.type === 'RestElement') {
    return element.argument.type === 'Identifier' ? element.argument.name : null;
  }
  if (!element.computed && element.key.type === 'Identifier') return element.key.name;

  const target = element.value.type === 'AssignmentPattern' ? element.value.left : element.value;
  return target.type === 'Identifier' ? target.name : null;
}

function isClientFile(ast: File): boolean {
  return ast.program.directives[0]?.value.value === 'use client';
}
