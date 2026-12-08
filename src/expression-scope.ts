/**
 * expression-scope.ts
 * Name resolution for template expressions: the free identifiers an
 * expression reads, and the names the browser's global scope provides.
 *
 * The runtime compiles every expression as
 * `function(<transformers>) { return function(<params>) { "use strict" … } }`,
 * so a bare name that is neither a parameter, a transformer nor a real global
 * is a ReferenceError on every evaluation.
 */

import * as ts from 'typescript';
import * as path from 'path';
import * as fs from 'fs';

/** One bare identifier an expression reads, with offsets relative to the expression text. */
export interface FreeIdentifier {
    name: string;
    start: number;
    end: number;
    /** Read inside a lookup key (`list[name]`, `map[key + name]`, `list.at(name)`): used to look something up. */
    inLookupKey: boolean;
}

/**
 * True when `id` sits, at any depth, inside the argument of an element access
 * (`a[ … id … ]`) or of an `.at()` call (`a.at( … id … )`, its spelled-out
 * twin). Stops at a function boundary: in `a[rows.findIndex(r => r.n === id)]`
 * the key is the callback's result, `id` is only compared.
 */
function isInLookupKey(id: ts.Node): boolean {
    for (let child: ts.Node = id, parent = id.parent; parent !== undefined; child = parent, parent = parent.parent) {
        if (ts.isElementAccessExpression(parent) && (parent.argumentExpression === child)) return true;
        if (ts.isCallExpression(parent) && parent.arguments.some(a => a === child) &&
            ts.isPropertyAccessExpression(parent.expression) && (parent.expression.name.text === 'at')) return true;
        if (ts.isFunctionLike(parent) || ts.isSourceFile(parent)) return false;
    }
    return false;
}

/**
 * The free identifiers of an expression, in source order: every bare name it
 * reads that the expression itself does not declare. Skipped: property names
 * (`a.b`, `a?.b`), object-literal keys and method names, labels, `new.target`,
 * names only used under `typeof` (which never throws) and anything the
 * expression declares (arrow / function parameters, destructured names,
 * `let` / `const` / `var`, function and class names, catch bindings) —
 * declarations count for the whole expression, regardless of block scope, so
 * this errs towards silence.
 *
 * `statements` selects the runtime's multiple-statement form
 * (`<expr>;\nreturn;`) instead of `return (<expr>);`. Returns undefined when
 * TypeScript cannot parse the text cleanly (the compile check reports that).
 */
export function collectFreeIdentifiers(expression: string, statements: boolean): FreeIdentifier[] | undefined {
    const head = statements ? 'function __nb__() {\n' : 'function __nb__() {\nreturn (';
    const tail = statements ? ';\nreturn;}' : ');}';
    const sourceFile = ts.createSourceFile('expression.js', head + expression + tail, ts.ScriptTarget.Latest,
                                          true, ts.ScriptKind.JS);
    if (((sourceFile as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics?.length ?? 0) > 0) {
        return undefined;
    }

    const declared = new Set<string>();
    const references: ts.Identifier[] = [];

    const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node)) {
            if (isValueReference(node)) {
                references.push(node);
            }
            return;
        }

        if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) &&
            ts.isIdentifier(node.name)) {
            declared.add(node.name.text);
        } else if ((ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) ||
                    ts.isClassExpression(node) || ts.isClassDeclaration(node)) && (node.name !== undefined)) {
            declared.add(node.name.text);
        }

        ts.forEachChild(node, visit);
    };
    ts.forEachChild(sourceFile, visit);

    return references
        .filter(id => !declared.has(id.text))
        .map(id => {
            const start = id.getStart(sourceFile) - head.length;
            return { name: id.text, start, end: start + id.text.length, inLookupKey: isInLookupKey(id) };
        })
        .filter(id => (id.start >= 0) && (id.end <= expression.length));
}

/** True when an identifier node reads a variable (as opposed to naming a property, key, label or declaration). */
function isValueReference(id: ts.Identifier): boolean {
    const parent = id.parent;

    if (ts.isPropertyAccessExpression(parent) && (parent.name === id)) return false;
    if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) ||
         ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent)) && (parent.name === id)) return false;
    if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent)) && (parent.name === id)) return false;
    if (ts.isBindingElement(parent) && ((parent.name === id) || (parent.propertyName === id))) return false;
    if ((ts.isFunctionExpression(parent) || ts.isFunctionDeclaration(parent) ||
         ts.isClassExpression(parent) || ts.isClassDeclaration(parent)) && (parent.name === id)) return false;
    if ((ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) && (parent.label === id)) return false;
    if (ts.isMetaProperty(parent)) return false;
    // `typeof missing` evaluates to 'undefined' instead of throwing
    if (ts.isTypeOfExpression(parent)) return false;

    return true;
}

/**
 * Bare names every browser expression can read without a declaration: the
 * value-level globals of TypeScript's ES and DOM libs, plus the few the libs
 * do not declare. `windowOnly` holds the lowercase DOM-only ones (`name`,
 * `close`, `status`, …) — the names a template most easily reads by accident
 * instead of a same-named class member.
 */
export interface GlobalNameCatalog {
    all: ReadonlySet<string>;
    windowOnly: ReadonlySet<string>;
}

const LANGUAGE_GLOBALS = ['undefined', 'NaN', 'Infinity', 'globalThis', 'arguments', 'eval'];

const LIB_FILE = /^lib\.(?:es\d+|esnext|dom|decorators)[\w.]*\.d\.ts$/i;
const LIB_DECLARATION = /^declare\s+(?:var|let|const|function|namespace|module|class|enum)\s+([A-Za-z_$][\w$]*)/gm;

let catalog: GlobalNameCatalog | null | undefined;

/**
 * The browser global catalog, read once from the `lib.*.d.ts` files next to
 * the TypeScript compiler. Undefined when they cannot be read (a host that
 * bundles TypeScript without its lib folder): callers must then stay silent
 * about unresolved names instead of guessing.
 */
export function getGlobalNameCatalog(): GlobalNameCatalog | undefined {
    if (catalog === undefined) {
        catalog = readGlobalNameCatalog();
    }
    return catalog ?? undefined;
}

function readGlobalNameCatalog(): GlobalNameCatalog | null {
    try {
        const libDirectory = path.dirname(ts.getDefaultLibFilePath({}));
        const files = fs.readdirSync(libDirectory).filter(f => LIB_FILE.test(f));

        const es = new Set<string>(LANGUAGE_GLOBALS);
        const dom = new Set<string>();
        for (const file of files) {
            const target = file.toLowerCase().startsWith('lib.dom') ? dom : es;
            const text = fs.readFileSync(path.join(libDirectory, file), 'utf8');
            LIB_DECLARATION.lastIndex = 0;
            let match: RegExpExecArray | null;
            while ((match = LIB_DECLARATION.exec(text)) !== null) {
                target.add(match[1]);
            }
        }

        // a lib folder without lib.dom / lib.es5 is not one we can trust
        if (!dom.has('window') || !es.has('Math')) {
            return null;
        }

        return {
            all: new Set([...es, ...dom]),
            windowOnly: new Set([...dom].filter(n => !es.has(n) && /^[a-z]/.test(n))),
        };
    } catch {
        return null;
    }
}
