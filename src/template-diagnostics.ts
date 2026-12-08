/**
 * template-diagnostics.ts
 * Host-independent template validation — the single source of truth for every
 * nb-* check, shared by the VS Code diagnostics provider (squiggles) and the
 * Parcel validator plugin (build-time errors). Works on a `ParsedTemplate`
 * plus the `DecoratorAnalyzer` view of the project and reports plain
 * document offsets, so it never touches the `vscode` API:
 * - Unknown nb-* attribute names (typos)
 * - References to non-existent class members (this.nonExistent)
 * - nb-case / nb-default without parent nb-switch
 * - Bare names no scope provides (repeat / injected params outside their
 *   handler, lowercased repeat prefixes and nb-var names, unknown names)
 * - Binding shapes the runtime rejects or silently ignores
 * - nb-var evaluation order, per-element handler collisions
 * - Expressions the runtime cannot compile (or compiles as statements)
 * - nb-class / nb-style entry structure (quoted keys included)
 * - nb-bound and '#' values reading a repeat's params (rows are reused)
 * - Containers, aspects and templates no project class registers
 */

import { ParsedTemplate, TemplateAttribute, TemplateElement, getAllLocalVars, findEnclosingElement, isEvaluatedBinding, kebabToCamelCase, RESERVED_CONTEXT_NAMES } from './template-parser';
import { parseExpression, maskNonCode } from './expression-parser';
import { collectFreeIdentifiers, getGlobalNameCatalog, FreeIdentifier } from './expression-scope';
import { isNAttribute, getHandlerInfo, ALL_NB_ATTRIBUTES, PREFIX_ATTRIBUTES, COMMON_DOM_EVENTS } from './attribute-registry';
import { getAllGlobalObjects, getAllGlobalFunctions, getAllGlobalConstants } from './globals-registry';
import { DecoratorAnalyzer, TemplateAssociation } from './decorator-analyzer';
import { Constants } from './constants';

/**
 * How sure a check is, judged from the template text alone:
 * - Error: the template itself is broken — an expression that does not
 *   compile, a malformed binding, a handler collision. No runtime state can
 *   make it work.
 * - Warning: wrong as far as the analyzed TypeScript can tell, but something
 *   created at runtime could still satisfy it — a member missing on the class
 *   (assigned dynamically, or reached through an untyped object), an element
 *   that may be a component registered elsewhere.
 * - Information: legal, but very likely not what the author meant.
 */
export enum TemplateDiagnosticSeverity {
    Error = 'error',
    Warning = 'warning',
    Information = 'information',
}

export interface TemplateDiagnostic {
    /** Start offset in the template text. */
    start: number;
    /** End offset in the template text (exclusive). */
    end: number;
    message: string;
    severity: TemplateDiagnosticSeverity;
}

/**
 * Handlers the runtime accepts with an EMPTY (trimmed) value: the Attributes
 * constructor admits value-less names via KNOWN_HANDLERS_WITHOUT_VALUE
 * (nb-aspect…, nb-default) and the extension attributes (projection trio +
 * nb-component). Every OTHER empty-valued nb-* attribute logs "attributes
 * should have a value." and is dropped before any handler sees it.
 */
const EMPTY_VALUE_ALLOWED: ReadonlySet<string> = new Set([
    'nb-aspect', 'nb-default', 'nb-projection', 'nb-project-to', 'nb-project-instead', 'nb-component',
]);

/**
 * Handlers whose value the runtime evaluates as a JavaScript expression. The
 * '%' route-slot prefix is honored by nb-container ONLY — everywhere in this
 * set a leading '%' reaches `new Function` and is a guaranteed SyntaxError.
 * nb-style is deliberately absent (its value is split into `prop: expr`
 * entries before any expression is seen), as are nb-template (never
 * evaluated) and the projection/marker attributes (literal values).
 */
const EXPRESSION_VALUE_HANDLERS: ReadonlySet<string> = new Set([
    'nb-value', 'nb-html', 'nb-class', 'nb-if', 'nb-switch', 'nb-case', 'nb-repeat',
    'nb-exec', 'nb-bound', 'nb-event', 'nb-var', 'nb-attr', 'nb-prop', 'nb-in',
    'nb-in-ref', 'nb-aspect',
]);

/**
 * Handlers that run their expression for its side effect only — the result is
 * never displayed or applied, so the runtime's multiple-statement fallback
 * (`expr;\nreturn;`) is a legitimate way to write them. nb-event awaits a
 * returned Promise, but a statement list simply has none.
 */
const STATEMENT_HANDLERS: ReadonlySet<string> = new Set(['nb-event', 'nb-exec', 'nb-bound']);

/**
 * DOM properties the Properties handler rejects with a console error, keyed
 * by the lowercased camelCase name the runtime derives from the suffix.
 * `outerHTML` joined the runtime blocklist in the framework's 2026-07-13 fixes,
 * `__proto__` in the 2026-11-04 ones (framework L-22).
 */
const BLOCKED_PROP_TARGETS: ReadonlyMap<string, string> = new Map([
    ['classlist', "use 'nb-class' instead"],
    ['classname', "use 'nb-class' instead"],
    ['style', "use 'nb-style' instead"],
    ['textcontent', "use 'nb-value' instead"],
    ['innertext', "use 'nb-value' instead"],
    ['innerhtml', "use 'nb-html' instead"],
    ['outerhtml', "'outerHTML' cannot be changed at all"],
    ['__proto__', "'__proto__' cannot be changed (it would replace the element's prototype)"],
]);

const NB_EXACT_NAMES: ReadonlySet<string> = new Set(ALL_NB_ATTRIBUTES);

/**
 * Recognized nb-* attributes that do NOT make an element N-applicable at
 * runtime: `Attributes.isNApplicable` checks only KNOWN_HANDLERS_SET and
 * KNOWN_PREFIX_HANDLERS — the projection trio and nb-component live in
 * KNOWN_HANDLER_EXTENSIONS, which the applicability check never consults.
 */
const EXTENSION_ONLY_ATTRIBUTES: ReadonlySet<string> = new Set([
    'nb-component', 'nb-projection', 'nb-project-to', 'nb-project-instead',
]);

/**
 * Exact handler names that grant N-applicability (mirror of the runtime's
 * KNOWN_HANDLERS_SET — matched against the FULL attribute name, so a dead
 * suffixed spelling like 'nb-value:foo' does not qualify).
 */
const EXACT_APPLICABLE_HANDLERS: ReadonlySet<string> = new Set(
    ALL_NB_ATTRIBUTES.filter(a => !PREFIX_ATTRIBUTES.includes(a) && !EXTENSION_ONLY_ATTRIBUTES.has(a)));

/**
 * Prefix handlers that do NOT grant N-applicability: the runtime keeps
 * nb-in / nb-in-ref in KNOWN_HANDLER_PREFIX_EXTENSIONS (framework L-21), read
 * only by the nb-container / component handler on the same element. They are
 * still system attributes, so they stay reserved as `nb-attr:` targets.
 */
const NON_APPLICABLE_PREFIX_ATTRIBUTES: ReadonlySet<string> = new Set(['nb-in', 'nb-in-ref']);

/**
 * Prefix handlers that grant N-applicability, WITH their ':' separator
 * (runtime KNOWN_PREFIX_HANDLERS_WITH_META_SEPARATOR, framework L-16): 'nb-var:x'
 * qualifies, 'nb-variant' does not.
 */
const APPLICABLE_PREFIX_ATTRIBUTES: ReadonlyArray<string> =
    PREFIX_ATTRIBUTES.filter(p => !NON_APPLICABLE_PREFIX_ATTRIBUTES.has(p)).map(p => p + ':');

/** Prefix handlers that are also valid bare (runtime KNOWN_PREFIX_HANDLERS_WITH_OPTIONAL_META). */
const BARE_VALID_PREFIX_ATTRIBUTES: ReadonlySet<string> = new Set(['nb-repeat']);

/**
 * True when this attribute makes its element N-applicable at runtime.
 * Mirrors `Attributes.isNApplicable`: exact KNOWN_HANDLERS_SET membership, a
 * bare 'nb-repeat', or a startsWith match against a prefix handler WITH its
 * ':' (framework L-16) — so look-alikes such as 'nb-eventx', 'nb-variant' or
 * 'nb-index' do not qualify, and nb-in / nb-in-ref never do (L-21). Checked
 * on the normalized full name; the parser's W3C normalization maps '--' to
 * ':' ('data-nb-var--x' → 'nb-var:x').
 */
function grantsNApplicability(attr: TemplateAttribute): boolean {
    return EXACT_APPLICABLE_HANDLERS.has(attr.fullName) ||
           BARE_VALID_PREFIX_ATTRIBUTES.has(attr.fullName) ||
           APPLICABLE_PREFIX_ATTRIBUTES.some(p => attr.fullName.startsWith(p));
}

/** Lowercased names of the common DOM events (for the broken-debounce check). */
const KNOWN_DOM_EVENT_NAMES: ReadonlySet<string> = new Set(COMMON_DOM_EVENTS.map(e => e.name.toLowerCase()));

interface RuntimeEventKey {
    /** The event name the runtime subscribes to (also its expression-map key). */
    eventName: string;
    /** Text after the last ':' (present only when that ':' is not the first character). */
    tail?: string;
    /** Debounce the runtime reads from `tail` with parseInt, when it yields a number. */
    debounce?: number;
}

/**
 * Mirror of the Events handler constructor: the text after 'nb-event:' is
 * split at its LAST ':' only when `parseInt(tail, 10)` is a number; otherwise
 * the whole remainder is the event name ('nb-event:plugin:ready' → 'plugin:ready',
 * 'nb-event:click:abc' → 'click:abc', 'nb-event:click:300abc' → 'click' + 300).
 * The browser lowercases attribute names, so the result is lowercased.
 */
function runtimeEventKey(attr: TemplateAttribute): RuntimeEventKey {
    const raw = attr.fullName.substring('nb-event:'.length).toLowerCase();
    const index = raw.lastIndexOf(':');
    if (index > 0) {
        const tail = raw.substring(index + 1);
        const debounce = parseInt(tail, 10);
        return isNaN(debounce) ? { eventName: raw, tail } : { eventName: raw.substring(0, index), tail, debounce };
    }
    return { eventName: raw };
}

/**
 * Example suffixes for the R7-4 missing-suffix diagnostic, so the message
 * shows a concrete correct spelling per handler.
 */
const PREFIX_SUFFIX_EXAMPLES: ReadonlyMap<string, string> = new Map([
    ['nb-event', 'click'],
    ['nb-attr', 'title'],
    ['nb-prop', 'value'],
    ['nb-var', 'name'],
    ['nb-in', 'data'],
    ['nb-in-ref', 'items'],
    ['nb-aspect', 'tooltip'],
]);

/**
 * Mirror of `Helpers.isValidIdentifier`: a name is valid when it compiles as
 * a strict-mode function parameter. That accepts every Unicode identifier
 * ('café') and rejects strict-mode reserved words ('default', 'let', 'eval')
 * — a regex gets both wrong. The function is constructed, never called.
 */
function isValidIdentifier(name: string): boolean {
    if (name.length === 0) {
        return false;
    }
    try {
        return typeof (new Function(name, `"use strict"\nreturn ${name};`)) === 'function';
    } catch {
        return false;
    }
}

/**
 * Framework-internal marker (L-35): set by NElementProjection on projected
 * clones so TreeBuilder re-binds them in the authoring context. Never authored.
 */
const ENCAPSULATED_MARKER = 'nb-encapsulated';

/**
 * Mirror of the Attributes constructor's reserved-name rejection for
 * `nb-attr:` targets (framework L-16): exact known handler / extension names
 * and bare prefix-handler names ('nb-var', 'nb-in', …) are blocked, and so is
 * anything starting with a prefix handler PLUS its ':' ('nb-var:x'). A
 * look-alike such as 'nb-index' or 'nb-variant' is NOT blocked. W3C spellings
 * are normalized first so both modes are covered.
 */
function isFrameworkReservedAttrTarget(suffix: string): boolean {
    const lower = suffix.toLowerCase();
    const normalized = lower.startsWith('data-nb-')
        ? 'nb-' + lower.substring('data-nb-'.length).replace(/--/g, ':')
        : lower;
    return NB_EXACT_NAMES.has(normalized) || (normalized === ENCAPSULATED_MARKER) ||
           PREFIX_ATTRIBUTES.some(p => normalized.startsWith(p + ':'));
}

/**
 * Compute every diagnostic for one parsed template. `htmlFilePath` selects the
 * TS classes the template belongs to (member checks run only when the
 * analyzer associates the file with at least one class). Never throws for a
 * well-formed `ParsedTemplate`; hosts still wrap the call so one broken file
 * cannot wedge validation of the rest.
 */
export function computeTemplateDiagnostics(parsed: ParsedTemplate, htmlFilePath: string,
                                           analyzer: DecoratorAnalyzer): TemplateDiagnostic[] {
    const diagnostics: TemplateDiagnostic[] = [];
    const associations = analyzer.getAssociationsForHtml(htmlFilePath);

    // Runtime transformer function names (lowercased) — used by the
    // nb-var name checks here and by checkVarEvaluationOrder.
    const transformerNames = new Set<string>();
    // exact-case names too: Repeat compares its prefixed names with
    // `Environment.transformers.names.indexOf` (case-sensitive)
    const transformerFunctionNames = new Set<string>();
    for (const t of analyzer.getEntitiesByType('transformer')) {
        const fnName = t.transformerFunctionName ?? t.name;
        if (fnName) {
            transformerNames.add(fnName.toLowerCase());
            transformerFunctionNames.add(fnName);
        }
    }

    // Registered component tags (lowercased) — a component host element is
    // N-applicable at runtime even with no nb-attributes, which matters
    // for the nb-case parent-switch rule and the element-trap checks.
    const componentTags = new Set<string>(
        analyzer.getEntitiesByType('component').map(e => e.name.toLowerCase()));

    // Members this template creates itself (`this._dragIndex = index` in an
    // nb-event): they exist at runtime for every other binding of the template.
    const templateAssignedMembers = collectTemplateAssignedMembers(parsed);

    for (const binding of parsed.allBindings) {
        // 1. Check for unknown nb-* attribute names. The runtime supports
        // custom nb-* attributes (Attributes keeps them as plain attributes),
        // so an unknown name is a likely typo, not a broken template.
        if (binding.baseName === ENCAPSULATED_MARKER) {
            diagnostics.push({
                start: binding.nameSpan.start,
                end: binding.nameSpan.end,
                message: `'${ENCAPSULATED_MARKER}' is a framework-internal marker (set on projected content) — written in a template it makes the runtime bind this element in the PARENT context instead of this one. Remove it.`,
                severity: TemplateDiagnosticSeverity.Error,
            });
            continue;
        }
        if (!isNAttribute(binding.baseName)) {
            diagnostics.push({
                start: binding.nameSpan.start,
                end: binding.nameSpan.end,
                message: `Unknown ${Constants.DISPLAY_NAME} attribute: '${binding.baseName}'. The runtime keeps it as a plain HTML attribute and binds nothing. Did you mean one of the known nb-* attributes?`,
                severity: TemplateDiagnosticSeverity.Warning,
            });
            continue;
        }

        // 2. Check nb-case / nb-default without parent nb-switch
        if (binding.baseName === 'nb-case' || binding.baseName === 'nb-default') {
            if (!hasParentSwitch(parsed, binding.nameSpan.start, componentTags)) {
                diagnostics.push({
                    start: binding.nameSpan.start,
                    end: binding.nameSpan.end,
                    message: `'${binding.baseName}' must be a direct child of an element with 'nb-switch'.`,
                    severity: TemplateDiagnosticSeverity.Error,
                });
            }
        }

        // 2b. Suffix/value sanity checks for patterns that are silent or
        // fatal at runtime (see the round-4 audit).
        checkBindingShape(binding, transformerNames, transformerFunctionNames, diagnostics);

        // '@' (constant literal) and '%' (route slot) values are never
        // evaluated as expressions — validating them produced spurious
        // warnings for literals that merely contain 'this.' or 'item'.
        const isEvaluated = isEvaluatedBinding(binding);

        // 3. Validate member references if we have TS class associations
        if (associations.length > 0 && binding.expression && isEvaluated) {
            const exprInfo = parseExpression(binding.expression, binding.expressionPrefix);

            for (const ref of exprInfo.memberReferences) {
                const found = templateAssignedMembers.has(ref.rootMember) ||
                              associations.some(assoc => assoc.members.some(m => m.name === ref.rootMember));

                if (!found) {
                    const absoluteStart = binding.valueSpan.start + binding.expressionOffset + ref.start;
                    const absoluteEnd = binding.valueSpan.start + binding.expressionOffset + ref.end;

                    const classNames = associations.map(a => a.className).join(' | ');
                    diagnostics.push({
                        start: absoluteStart,
                        end: absoluteEnd,
                        message: `Property '${ref.rootMember}' does not exist on '${classNames}'.`,
                        // a member can also be assigned at runtime
                        severity: TemplateDiagnosticSeverity.Warning,
                    });
                }
            }
        }
    }

    // 4. (Bare names — repeat parameters, injected parameters, unknown
    // identifiers — are resolved by the scope check that runs on every
    // compiled expression in step 7.)

    // 5. nb-var evaluation-order checks (template-only semantics — no
    // TS association required).
    checkVarEvaluationOrder(parsed, transformerNames, diagnostics);

    // 6. Element-level runtime traps: duplicate nb-event subscriptions,
    // nb-in vs nb-in-ref collisions, inputs nothing consumes.
    checkElementTraps(parsed, componentTags, diagnostics);
    checkDuplicateDefaults(parsed, componentTags, diagnostics);

    // 7. Expressions the runtime cannot compile, plus the nb-class /
    // nb-style entry structure the handlers parse at construction; every
    // expression that compiles then goes through the scope check.
    checkExpressions(parsed, diagnostics,
                     createScopeCheck(parsed, associations, transformerNames, transformerFunctionNames, diagnostics));

    // 8. Entity names no analyzed class registers (TS association required —
    // without one the project was not analyzed and every name would miss).
    if (associations.length > 0) {
        checkEntityReferences(parsed, analyzer, diagnostics);
    }

    return diagnostics;
}

/**
 * Mirror of `Variables.bind`'s left-to-right evaluation:
 * - The FIRST nb-var expression on an element runs with the parent
 *   execution params only — no sibling nb-var (including itself) exists
 *   as a parameter yet, so referencing one is a runtime ReferenceError
 *   (unless the name also resolves via an ancestor nb-var, an enclosing
 *   nb-repeat's context params, or a browser global — `new Function`
 *   bodies see `window` properties).
 * - From the second nb-var on, the element's WHOLE var map is applied
 *   (it is pre-seeded with every declared name and REPLACES same-named
 *   ancestor params), so later siblings and the var itself are defined
 *   but still `undefined` — legal, flagged as Information only.
 * Names the runtime refuses to create (reserved context names,
 * case-insensitive transformer collisions) never enter the var map and
 * are excluded from both sides of the check.
 */
function checkVarEvaluationOrder(parsed: ParsedTemplate, transformerNames: ReadonlySet<string>,
                                 diagnostics: TemplateDiagnostic[]): void {
    for (const el of parsed.elements) {
        const varAttrs = el.nbAttributes.filter(a => a.baseName === 'nb-var' && a.suffix);
        if (varAttrs.length === 0) continue;

        // Vars the runtime actually creates on this element, in document
        // (= evaluation) order.
        const created = varAttrs
            .map(attr => ({ attr, name: kebabToCamelCase(attr.suffix!) }))
            .filter(v => !RESERVED_CONTEXT_NAMES.has(v.name.toLowerCase()) &&
                         !transformerNames.has(v.name.toLowerCase()) &&
                         isValidIdentifier(v.name));
        if (created.length === 0) continue;

        // Ancestor-declared var names stay visible to the FIRST var's
        // expression (its params are the untouched parent params).
        // Reserved / transformer-colliding names are excluded — the
        // runtime never created those ancestor vars either.
        const ancestorVarNames = new Set<string>();
        for (let cur = el.parent; cur; cur = cur.parent) {
            for (const attr of cur.nbAttributes) {
                if (attr.baseName === 'nb-var' && attr.suffix) {
                    const name = kebabToCamelCase(attr.suffix);
                    if (RESERVED_CONTEXT_NAMES.has(name.toLowerCase())) continue;
                    if (transformerNames.has(name.toLowerCase())) continue;
                    ancestorVarNames.add(name);
                }
            }
        }

        // nb-repeat context params are ALSO in the parent params the first
        // var evaluates with — a sibling var shadowing a prefixed repeat
        // param (e.g. 'outerItem') must not be flagged as a ReferenceError:
        // the first var legally reads the repeat's value. The walk includes
        // the element itself (a repeat here clones it, and the clone's vars
        // receive the repeat params). Unprefixed item/index/count are
        // reserved var names, so only prefixed params can collide with a
        // `created` entry.
        const repeatParamNames = new Set<string>();
        for (let cur: typeof el | undefined = el; cur; cur = cur.parent) {
            for (const attr of cur.nbAttributes) {
                if (attr.baseName === 'nb-repeat' && attr.suffix) {
                    // The runtime prefix is the browser-LOWERCASED
                    // attribute remainder used verbatim.
                    const prefix = attr.suffix.toLowerCase();
                    repeatParamNames.add(`${prefix}Item`);
                    repeatParamNames.add(`${prefix}Index`);
                    repeatParamNames.add(`${prefix}Count`);
                }
            }
        }

        for (let k = 0; k < created.length; k++) {
            const { attr } = created[k];
            if (!attr.expression || !isEvaluatedBinding(attr)) continue;

            const masked = maskNonCode(attr.expression);
            const arrowParams = collectArrowParams(masked);
            const prefixLen = attr.expressionOffset;

            for (let j = 0; j < created.length; j++) {
                const refName = created[j].name;
                if (arrowParams.has(refName)) continue;

                if (k === 0) {
                    // Resolvable through the parent params (ancestor vars,
                    // repeat context params) or as a bare browser global —
                    // not an error for the first var.
                    if (ancestorVarNames.has(refName) || repeatParamNames.has(refName) ||
                        GLOBAL_SCOPE_NAMES.has(refName)) continue;
                } else if (j < k) {
                    // Earlier sibling — already evaluated, fine.
                    continue;
                }
                // (For k > 0 even ancestor/global names are shadowed by
                // the pre-seeded var map, so no exclusions apply.)

                const idx = findIdentifierValueIndex(masked, refName);
                if (idx < 0) continue;

                const start = attr.valueSpan.start + prefixLen + idx;
                const end = start + refName.length;

                if (k === 0) {
                    diagnostics.push({
                        start,
                        end,
                        message: j === k
                            ? `'${refName}' is not visible here: an 'nb-var' cannot read its own value, and the first 'nb-var' on an element has no sibling var parameters at all — this throws a ReferenceError at runtime.`
                            : `'${refName}' is not visible here: the first 'nb-var' on an element is evaluated before any sibling 'nb-var' exists — this throws a ReferenceError at runtime. Move '${attr.fullName}' after 'nb-var:${created[j].attr.suffix}'.`,
                        severity: TemplateDiagnosticSeverity.Error,
                    });
                } else {
                    diagnostics.push({
                        start,
                        end,
                        message: j === k
                            ? `'${refName}' is undefined during its own evaluation — an 'nb-var' cannot read its own value.`
                            : `'${refName}' is still undefined here: sibling 'nb-var's evaluate left-to-right and 'nb-var:${created[j].attr.suffix}' comes later.`,
                        severity: TemplateDiagnosticSeverity.Information,
                    });
                }
            }
        }
    }
}

/**
 * Static shape checks for patterns that are silent or fatal at runtime
 * (round-4 audit, L8). Anchored on the attribute NAME span. Premise for
 * the case checks: the browser ASCII-lowercases attribute names before
 * the framework sees them (verified against jsdom/HTML spec).
 */
function checkBindingShape(binding: TemplateAttribute, transformerNames: ReadonlySet<string>,
                           transformerFunctionNames: ReadonlySet<string>, diagnostics: TemplateDiagnostic[]): void {
    const pushOnName = (message: string, severity: TemplateDiagnosticSeverity) => diagnostics.push({
        start: binding.nameSpan.start,
        end: binding.nameSpan.end,
        message,
        severity,
    });

    const handler = getHandlerInfo(binding.baseName);

    // A ':' suffix on a non-suffix handler is never a binding: the full
    // name is not in the exact-match handler set and matches no prefix
    // handler, so since framework L-17 the runtime keeps it as a plain
    // attribute — no handler sees it, the element is not N-applicable
    // through it, and nothing is logged (round-6 audit, E2).
    if (handler !== undefined && !handler.isPrefix && binding.suffix !== undefined) {
        pushOnName(`'${binding.baseName}' does not take a ':' suffix — the runtime keeps '${binding.fullName}' as a plain attribute and binds nothing (no handler sees it, nothing is logged). Remove ':${binding.suffix}'.`,
                   TemplateDiagnosticSeverity.Error);
        return;
    }

    // Empty value: everything outside EMPTY_VALUE_ALLOWED logs
    // "… attributes should have a value." and never reaches a handler.
    if (!EMPTY_VALUE_ALLOWED.has(binding.baseName) && binding.value.trim().length === 0) {
        // A bare prefix handler ('nb-event=""') matches no known name, so the
        // runtime keeps it as a custom attribute — without any log.
        const isBarePrefix = (handler !== undefined) && handler.isPrefix &&
                             (binding.baseName !== 'nb-repeat') && !binding.suffix;
        pushOnName(isBarePrefix
                       ? `'${binding.fullName}' has neither a ':name' suffix nor a value — the runtime keeps it as a plain attribute and binds nothing (nothing is logged).`
                       : `'${binding.fullName}' has an empty value — the runtime logs "attributes should have a value." and drops the binding.`,
                   TemplateDiagnosticSeverity.Error);
        return;
    }

    // A prefix handler without its ':name' suffix binds nothing: every
    // consumer except nb-repeat reads suffixed keys only. Since framework
    // L-18 the runtime reports it ('incorrect binding found, <name>
    // should have a meta value …'); before that it was silently dead (round-7
    // audit, R7-4). The inverse of the E2 rule above.
    if (handler !== undefined && handler.isPrefix && binding.baseName !== 'nb-repeat' && !binding.suffix) {
        const example = PREFIX_SUFFIX_EXAMPLES.get(binding.baseName) ?? 'name';
        pushOnName(`'${binding.fullName}' is missing its ':name' suffix — every '${binding.baseName}' consumer reads only '${binding.baseName}:<name>' keys, so nothing is bound and the runtime logs 'incorrect binding found, ${binding.baseName} should have a meta value'. Write '${binding.baseName}:${example}="…"'.`,
                   TemplateDiagnosticSeverity.Error);
        return;
    }

    // nb-bound + '@': Bound.ts prepends '#' only when the value starts with
    // neither '#' nor '@', so '@' survives and makes the whole value a
    // constant literal — the executor receives a quoted string and nothing in
    // it ever runs (no error is logged either). Legal, but never intended.
    if (binding.baseName === 'nb-bound' && binding.expressionPrefix === '@') {
        pushOnName(`'@' makes 'nb-bound' a constant literal — the runtime never evaluates it, so nothing runs when the element is bound. nb-bound is always single-bind; write a plain expression.`,
                   TemplateDiagnosticSeverity.Warning);
    }

    // nb-style has NO whole-value prefix: entries are split into
    // 'prop: expr' FIRST, so the prefix char folds into the first
    // property name ('#opacity' — a silent dead style).
    if (binding.baseName === 'nb-style' && binding.expressionPrefix !== undefined) {
        pushOnName(`'${binding.expressionPrefix}' is not a whole-value prefix on 'nb-style' — the runtime splits 'prop: expr' entries first, so '${binding.expressionPrefix}' becomes part of the first property name (a silent dead style). Put '#' on the entry's own expression instead: 'prop: #expr'.`,
                   TemplateDiagnosticSeverity.Error);
    }

    // nb-class format detection runs on the RAW value — a leading prefix
    // makes the first char '#'/'@', so an array/conditional form is
    // mis-classified as ONE simple binding ('[…]' is a SyntaxError;
    // '{…}' compiles as a labeled statement block and evaluates to
    // undefined — no classes are ever applied).
    if (binding.baseName === 'nb-class' && binding.expressionPrefix !== undefined) {
        const classExpr = binding.expression.trim();
        if ((classExpr.startsWith('[') && classExpr.endsWith(']')) ||
            (classExpr.startsWith('{') && classExpr.endsWith('}'))) {
            pushOnName(`A leading '${binding.expressionPrefix}' disables nb-class's array/conditional format detection (it runs on the RAW value) — the whole value is treated as one simple expression and no classes are ever applied. Use a per-entry '#' inside the brackets instead.`,
                       TemplateDiagnosticSeverity.Error);
        }
    }

    // '%' outside nb-container: the route-slot prefix is honored by the
    // Container handler ONLY — here the runtime evaluates the value as an
    // expression, and 'return (%…)' is a guaranteed SyntaxError.
    if (binding.expressionPrefix === undefined &&
        EXPRESSION_VALUE_HANDLERS.has(binding.baseName) &&
        binding.expression.trimStart().startsWith('%')) {
        pushOnName(`'%' (route slot) is only honored by 'nb-container' — on '${binding.baseName}' the runtime evaluates this value as an expression, which is a guaranteed SyntaxError (dead binding).`,
                   TemplateDiagnosticSeverity.Error);
    }

    // nb-template requires a '@name' value — anything else logs
    // "template name should start with '@'." and the handler stays inert;
    // the value is NEVER evaluated as an expression (round-6 audit, E3).
    if (binding.baseName === 'nb-template' && binding.expressionPrefix !== '@') {
        pushOnName(`'nb-template' requires a '@templateName' value — the runtime logs "template name should start with '@'." and stays inert; the value is never evaluated as an expression, so this binding is dead.`,
                   TemplateDiagnosticSeverity.Error);
    }

    // nb-attr targets the runtime rejects with a console error.
    if (binding.baseName === 'nb-attr' && binding.suffix) {
        const attrTarget = binding.suffix.toLowerCase();
        if (attrTarget === 'class' || attrTarget === 'style') {
            pushOnName(`The runtime rejects '${binding.fullName}' with a console error — use '${attrTarget === 'class' ? 'nb-class' : 'nb-style'}' instead.`,
                       TemplateDiagnosticSeverity.Error);
        } else if (isFrameworkReservedAttrTarget(binding.suffix)) {
            pushOnName(`'${binding.suffix}' is a framework-reserved attribute name — the runtime rejects '${binding.fullName}' with "system (${binding.suffix}) attribute changes are not allowed.".`,
                       TemplateDiagnosticSeverity.Error);
        }
    }

    // nb-prop targets the runtime rejects with a console error
    // (blocklist incl. outerHTML since the 2026-07-13 framework fixes).
    if (binding.baseName === 'nb-prop' && binding.suffix) {
        const propTarget = kebabToCamelCase(binding.suffix).toLowerCase();
        const hint = BLOCKED_PROP_TARGETS.get(propTarget);
        if (hint !== undefined) {
            pushOnName(`The runtime rejects '${binding.fullName}' with a console error — ${hint}.`,
                       TemplateDiagnosticSeverity.Error);
        }
    }

    // nb-in:__proto__ / nb-in-ref:__proto__ are rejected at construction
    // by ContextedBase (framework L-22) and never delivered.
    if ((binding.baseName === 'nb-in' || binding.baseName === 'nb-in-ref') && binding.suffix &&
        kebabToCamelCase(binding.suffix) === '__proto__') {
        pushOnName(`The runtime rejects '${binding.fullName}' with a console error — an input cannot replace the context's prototype.`,
                   TemplateDiagnosticSeverity.Error);
    }

    // nb-default must have an EMPTY value — with any value the Default
    // handler logs "nb-default can't have a value." and stays inert.
    if (binding.baseName === 'nb-default' && binding.value.trim().length > 0) {
        pushOnName(`'nb-default' must have no value — the runtime logs "nb-default can't have a value." and this element will not act as the default branch. Write it as a bare attribute: 'nb-default'.`,
                   TemplateDiagnosticSeverity.Error);
    }

    // nb-repeat prefix: the runtime uses the browser-lowercased remainder
    // VERBATIM; Repeat refuses a prefix that is not a valid identifier or
    // whose '<prefix>Item' / 'Index' / 'Count' names a transformer — the
    // repeat is then not created at all.
    if (binding.baseName === 'nb-repeat' && binding.suffix) {
        const runtimePrefix = binding.suffix.toLowerCase();
        const collision = ['Item', 'Index', 'Count'].map(p => runtimePrefix + p).find(n => transformerFunctionNames.has(n));
        if (!isValidIdentifier(runtimePrefix)) {
            pushOnName(`Repeat prefix '${runtimePrefix}' is not a valid JavaScript identifier — the runtime logs "repeat prefix '${runtimePrefix}' name cannot be created, it is not a valid identifier." and does not repeat this element. Use a letters-only prefix.`,
                       TemplateDiagnosticSeverity.Error);
        } else if (collision !== undefined) {
            pushOnName(`Repeat prefix '${runtimePrefix}' produces '${collision}', the name of a registered @Transformer — the runtime logs "repeat prefix '${runtimePrefix}' name cannot be created, it conflicts with the '${collision}' transformer." and does not repeat this element. Choose another prefix.`,
                       TemplateDiagnosticSeverity.Error);
        } else if (/[A-Z]/.test(binding.suffix)) {
            pushOnName(`Attribute names are lowercased by the browser — this repeat injects '${runtimePrefix}Item' / '${runtimePrefix}Index' / '${runtimePrefix}Count' (not '${binding.suffix}Item' …). Prefer an all-lowercase prefix.`,
                       TemplateDiagnosticSeverity.Information);
        }
    }

    if (binding.baseName === 'nb-event' && binding.suffix) {
        // Uppercase letters never reach the runtime: the browser
        // lowercases the attribute name, so the subscription is to the
        // lowercased event. Since framework L-26, EventDispatcher.dispatch
        // and @Eventer lowercase the name they dispatch, so those match;
        // only an Event created elsewhere keeps its camelCase name.
        if (/[A-Z]/.test(binding.suffix)) {
            pushOnName(`Attribute names are lowercased by the browser — this subscribes to '${binding.suffix.toLowerCase()}', not '${binding.suffix}'. EventDispatcher.dispatch() and @Eventer lowercase their names too, so they still match, but an Event created elsewhere (new CustomEvent('${binding.suffix}'), or one passed pre-built to dispatch(event)) will not. Prefer a lowercase or kebab-case name.`,
                       TemplateDiagnosticSeverity.Information);
        }

        // Debounce segment: the runtime takes the LAST ':' segment as the
        // debounce only when parseInt reads a number from it; otherwise the
        // whole remainder is the event name, silently (namespaced names
        // like 'plugin:ready' are legal, so only a known DOM event or an
        // empty tail is flagged as a broken debounce).
        const eventKey = runtimeEventKey(binding);
        if (eventKey.tail !== undefined) {
            if (eventKey.debounce !== undefined) {
                if (!/^\d+$/.test(eventKey.tail)) {
                    pushOnName(`'${eventKey.tail}' is read as a ${eventKey.debounce} ms debounce (the runtime parses it with parseInt). Write a plain number of milliseconds (e.g. 'nb-event:${eventKey.eventName}:300').`,
                               TemplateDiagnosticSeverity.Error);
                }
            } else {
                const head = eventKey.eventName.substring(0, eventKey.eventName.lastIndexOf(':'));
                if (eventKey.tail === '' || KNOWN_DOM_EVENT_NAMES.has(head)) {
                    pushOnName(`'${eventKey.tail}' is not a valid debounce value — the runtime keeps the whole name and subscribes to an event literally named '${eventKey.eventName}', which never fires, and logs nothing. Use a plain number of milliseconds (e.g. 'nb-event:${head}:300').`,
                               TemplateDiagnosticSeverity.Error);
                }
            }
        }
    }

    if (binding.baseName === 'nb-var' && binding.suffix) {
        const varName = kebabToCamelCase(binding.suffix);
        if (RESERVED_CONTEXT_NAMES.has(varName.toLowerCase())) {
            pushOnName(`'${varName}' is a reserved context name — the runtime refuses to create this variable (it would shadow an injected parameter). Rename the variable.`,
                       TemplateDiagnosticSeverity.Error);
        } else if (transformerNames.has(varName.toLowerCase())) {
            pushOnName(`'${varName}' collides with a registered @Transformer name (case-insensitive) — the runtime refuses to create this variable. Rename the variable.`,
                       TemplateDiagnosticSeverity.Error);
        } else if (!isValidIdentifier(varName)) {
            pushOnName(`Variable name '${binding.suffix}' maps to '${varName}', which is not a valid JavaScript identifier — the runtime logs "value with '${varName}' name cannot be created, '${varName}' is not a valid identifier." and does not create it. Use letter-initial kebab-case segments that are not reserved words.`,
                       TemplateDiagnosticSeverity.Error);
        }
    }
}

/**
 * Per-element trap checks (round-6 audit, E9):
 * - Two nb-event attributes resolving to the same event name (computed
 *   like the runtime, see runtimeEventKey): the Events handler keys its
 *   expression map by event name, so only ONE handler survives — exact-
 *   duplicate attribute names are deduped by the browser, and different
 *   spellings like ':click' + ':click:300' keep the FIRST and log
 *   'multiple handlers for one event (…) are not supported.'. The others
 *   never fire.
 * - nb-in:x + nb-in-ref:x for the same (camelCased) input name: nb-in and
 *   nb-in-ref share one key space and nb-in is read first, so the nb-in
 *   binding is kept and the nb-in-ref one is skipped with
 *   'multiple handlers for one in (x) are not supported.' — whatever the
 *   attribute order (framework R3-5).
 * - nb-in / nb-in-ref on an element hosting no nb-container and no
 *   registered component tag: the inputs are never consumed. Restricted
 *   to dash-less tags so unanalyzed custom elements are never
 *   false-positived; dash-less component registrations are covered by
 *   the analyzer lookup (and a post-scan refresh() re-validates).
 */
function checkElementTraps(parsed: ParsedTemplate, componentTags: ReadonlySet<string>,
                           diagnostics: TemplateDiagnostic[]): void {
    const pushOnName = (attr: TemplateAttribute, message: string,
                        severity: TemplateDiagnosticSeverity = TemplateDiagnosticSeverity.Error) => diagnostics.push({
        start: attr.nameSpan.start,
        end: attr.nameSpan.end,
        message,
        severity,
    });

    for (const el of parsed.elements) {
        // Duplicate nb-event subscriptions, keyed by the runtime event name
        // (a numeric debounce segment is not part of it).
        const eventGroups = new Map<string, TemplateAttribute[]>();
        for (const attr of el.nbAttributes) {
            if (attr.baseName === 'nb-event' && attr.suffix) {
                const eventName = runtimeEventKey(attr).eventName;
                const group = eventGroups.get(eventName);
                if (group) {
                    group.push(attr);
                } else {
                    eventGroups.set(eventName, [attr]);
                }
            }
        }
        for (const [eventName, group] of eventGroups) {
            if (group.length < 2) continue;
            for (const attr of group) {
                pushOnName(attr, `Multiple 'nb-event' attributes on this element subscribe to '${eventName}' — the runtime keeps only the FIRST handler and logs 'multiple handlers for one event (${eventName}) are not supported.'; the others never fire. Merge them into one expression.`);
            }
        }

        // Two repeats on one element ('nb-repeat' + 'nb-repeat:x', or two
        // prefixes): Repeat reads only the FIRST in markup order and silently
        // ignores the rest (framework L-20, by design).
        const repeats = el.nbAttributes.filter(a => a.baseName === 'nb-repeat');
        for (const attr of repeats.slice(1)) {
            pushOnName(attr, `This element already has '${repeats[0].fullName}' — the runtime repeats by the first 'nb-repeat' in markup order and silently ignores '${attr.fullName}'. Nest a second element to repeat twice.`);
        }

        // nb-in vs nb-in-ref delivering to the same input: the runtime
        // reads nb-in first, so it keeps nb-in and skips nb-in-ref.
        const byValueNames = new Set<string>();
        for (const attr of el.nbAttributes) {
            if (attr.baseName === 'nb-in' && attr.suffix) {
                byValueNames.add(kebabToCamelCase(attr.suffix));
            }
        }
        if (byValueNames.size > 0) {
            for (const attr of el.nbAttributes) {
                if (attr.baseName === 'nb-in-ref' && attr.suffix &&
                    byValueNames.has(kebabToCamelCase(attr.suffix))) {
                    const inputName = kebabToCamelCase(attr.suffix);
                    pushOnName(attr, `Input '${inputName}' is also bound with 'nb-in' on this element — the runtime keeps the 'nb-in' binding and skips this 'nb-in-ref' one, logging 'multiple handlers for one in (${inputName}) are not supported.'. Remove one of the two.`);
                }
            }
        }

        // Inputs on an element that hosts neither a container nor a
        // component — nothing ever consumes them.
        const inputAttrs = el.nbAttributes.filter(a =>
            (a.baseName === 'nb-in' || a.baseName === 'nb-in-ref') && a.suffix);
        if (inputAttrs.length > 0) {
            const hostsContainer = el.nbAttributes.some(a => a.baseName === 'nb-container');
            const tag = el.tagName.toLowerCase();
            if (!hostsContainer && !tag.includes('-') && !componentTags.has(tag)) {
                for (const attr of inputAttrs) {
                    // the tag may be a component registered outside the analyzed sources
                    pushOnName(attr, `'${attr.fullName}' is never consumed — <${el.tagName}> hosts no 'nb-container' and is not a registered component tag, so this input is silently dead.`,
                               TemplateDiagnosticSeverity.Warning);
                }
            }
        }
    }
}

function hasParentSwitch(parsed: ParsedTemplate, offset: number, componentTags: ReadonlySet<string>): boolean {
    return findControllingSwitch(parsed, offset, componentTags) !== undefined;
}

/**
 * The element whose nb-switch controls the nb-case / nb-default at `offset`,
 * or undefined when there is none (see the rule below).
 */
function findControllingSwitch(parsed: ParsedTemplate, offset: number,
                               componentTags: ReadonlySet<string>): TemplateElement | undefined {
    // The runtime binds nb-case/nb-default to the switch of its DIRECT
    // nuBond parent: TreeBuilder attaches the children of non-applicable
    // elements to the nearest N-APPLICABLE ancestor. Applicability
    // (`NElement.isNApplicable`) comes from a KNOWN_HANDLERS_SET /
    // KNOWN_PREFIX_HANDLERS attribute or a registered component tag —
    // the projection trio, nb-component, nb-in / nb-in-ref and unmatched
    // unknown names do NOT grant it, so such wrappers are transparent at runtime and must
    // be transparent here too (round-7 audit, R7-1). A switch above the
    // nearest applicable ancestor does not control this case — the Case
    // handler logs "must have a direct nb-switch nuBond parent." and stays inert.
    // Unregistered dashed tags are treated as transparent (matching the
    // runtime's components-registry lookup; conservative for tags the
    // analyzer hasn't seen).
    for (const el of parsed.elements) {
        if (offset >= el.tagSpan.start && offset <= el.tagSpan.end) {
            let current = el.parent;
            while (current) {
                if (componentTags.has(current.tagName.toLowerCase()) ||
                    current.nbAttributes.some(grantsNApplicability)) {
                    // The nearest applicable ancestor must itself carry
                    // the switch (a component host carrying nb-switch is
                    // fine — its Switch handler has the expression).
                    return current.nbAttributes.some(attr => attr.fullName === 'nb-switch') ? current : undefined;
                }
                current = current.parent;
            }
            return undefined;
        }
    }
    return undefined;
}

/**
 * Mirror of `Switch.setDefault`: one switch accepts ONE nb-default — every
 * later one (tree = document order) is rejected with "there should be only
 * one nb-default for one nb-switch." and never acts as the default branch.
 * Only well-formed defaults (no value) register, so only those count.
 */
function checkDuplicateDefaults(parsed: ParsedTemplate, componentTags: ReadonlySet<string>,
                                diagnostics: TemplateDiagnostic[]): void {
    const defaultsBySwitch = new Map<TemplateElement, TemplateAttribute[]>();
    for (const binding of parsed.allBindings) {
        if ((binding.baseName !== 'nb-default') || (binding.suffix !== undefined) || (binding.value.trim().length > 0)) continue;

        const controllingSwitch = findControllingSwitch(parsed, binding.nameSpan.start, componentTags);
        if (controllingSwitch === undefined) continue;  // reported as "must be a direct child"

        const defaults = defaultsBySwitch.get(controllingSwitch);
        if (defaults === undefined) {
            defaultsBySwitch.set(controllingSwitch, [binding]);
        } else {
            defaults.push(binding);
        }
    }

    for (const defaults of defaultsBySwitch.values()) {
        for (const binding of defaults.slice(1)) {
            diagnostics.push({
                start: binding.nameSpan.start,
                end: binding.nameSpan.end,
                message: `This 'nb-switch' already has an 'nb-default' — the runtime keeps the first one and logs "there should be only one nb-default for one nb-switch."; this branch is never shown.`,
                severity: TemplateDiagnosticSeverity.Error,
            });
        }
    }
}

// ---- Expression compilation (mirror of ExpressionExecutor) ----

/**
 * Outcome of compiling one expression exactly the way the runtime does.
 * `statements`: the `return (expr);` form is a SyntaxError but the
 * multiple-statement fallback compiles — the expression never yields a value.
 */
type CompileResult =
    | { kind: 'expression' }
    | { kind: 'statements'; reason: string }
    | { kind: 'error'; reason: string };

/**
 * Mirror of `ExpressionExecutor.compileFunction`: a strict-mode
 * `return function(…) {\nreturn (<expr>);}` body first, then — only when that
 * is a SyntaxError — the multiple-statement body `<expr>;\nreturn;}`. The body
 * strings are byte-identical to the runtime's, because the edge cases depend
 * on them (a trailing `//` comment swallows `);}` of the first form, but the
 * newline in the second form saves it). Parameter names are left out: they
 * are identifiers the runtime supplies and cannot change whether the body
 * parses. The function is only CONSTRUCTED, never called — compiling template
 * text executes none of it.
 */
function compileExpression(expression: string): CompileResult {
    try {
        new Function('"use strict"\n' + 'return function() {\n' + `return (${expression});` + '}');
        return { kind: 'expression' };
    } catch (singleEx) {
        try {
            new Function('"use strict"\n' + 'return function() {\n' + `${expression};\n` + 'return;' + '}');
            return { kind: 'statements', reason: String(singleEx) };
        } catch (multiEx) {
            return { kind: 'error', reason: String(multiEx) };
        }
    }
}

/** One `;`-separated entry of an nb-class / nb-style value, with its source span. */
interface ValueEntry {
    /** Entry text as the runtime sees it (trimmed, escaped separators unescaped). */
    text: string;
    /** Start offset of the trimmed raw entry within the attribute value. */
    start: number;
    /** End offset (exclusive) of the trimmed raw entry within the attribute value. */
    end: number;
}

/**
 * Offset-tracking mirror of `Helpers.split` (framework L-15): the quote-aware
 * pass first, the plain pass when a '…' / "…" / `…` literal is unterminated.
 * A separator inside a literal is text, an escaped separator (`\;`) loses its
 * escape, a separator at index 0 is dropped, empty parts are skipped. Spans
 * point at the raw source text so a diagnostic can underline the entry.
 */
function splitValueEntries(value: string, separatorChar: string, separatorEscapeChar: string): ValueEntry[] {
    return splitValueEntriesInternal(value, separatorChar, separatorEscapeChar, true) ??
           splitValueEntriesInternal(value, separatorChar, separatorEscapeChar, false)!;
}

function splitValueEntriesInternal(value: string, separatorChar: string, separatorEscapeChar: string,
                                   quoteAware: boolean): ValueEntry[] | null {
    const result: ValueEntry[] = [];

    const trimmedValue = value.trim();
    if (trimmedValue.length === 0) {
        return result;
    }

    const base = value.length - value.trimStart().length;

    const pushEntry = (accumulator: string, rawStart: number, rawEnd: number) => {
        const text = accumulator.trim();
        if (text.length > 0) {
            const raw = trimmedValue.substring(rawStart, rawEnd);
            const leading = raw.length - raw.trimStart().length;
            const trailing = raw.length - raw.trimEnd().length;
            result.push({ text, start: base + rawStart + leading, end: base + rawEnd - trailing });
        }
    };

    let index = 0;
    let accumulator = '';
    let segmentStart = 0;
    let quoteChar: string | null = null;

    do {
        const currentChar = trimmedValue[index];
        if (quoteChar !== null) {
            if ((currentChar === separatorEscapeChar) && (trimmedValue[index + 1] === separatorChar)) {
                accumulator += trimmedValue[++index];
            } else if ((currentChar === '\\') && (index + 1 < trimmedValue.length)) {
                accumulator += currentChar + trimmedValue[++index];
            } else {
                accumulator += currentChar;
                if (currentChar === quoteChar) {
                    quoteChar = null;
                }
            }
        } else if (currentChar === separatorChar) {
            if (index > 0) {
                if (trimmedValue[index - 1] !== separatorEscapeChar) {
                    pushEntry(accumulator, segmentStart, index);
                    accumulator = '';
                    segmentStart = index + 1;
                } else {
                    accumulator = accumulator.substring(0, accumulator.length - 1) + currentChar;
                }
            } else {
                segmentStart = index + 1;
            }
        } else {
            if (quoteAware && ((currentChar === '`') ||
                               (((currentChar === '\'') || (currentChar === '"')) && !/[\w$]/.test(trimmedValue.charAt(index - 1))))) {
                quoteChar = currentChar;
            }

            accumulator += currentChar;
        }
    } while (++index < trimmedValue.length);

    if (quoteChar !== null) {
        return null;
    }

    pushEntry(accumulator, segmentStart, trimmedValue.length);

    return result;
}

/**
 * An expression that compiled, as the scope check receives it: the text the
 * runtime compiles (prefix stripped, trimmed), how it is compiled, and where
 * its characters sit in the document.
 */
interface CompiledExpression {
    binding: TemplateAttribute;
    /** The element carrying the binding (undefined for a `{{ }}` interpolation). */
    element: TemplateElement | undefined;
    expression: string;
    /** Compiled with the multiple-statement fallback. */
    statements: boolean;
    /** Written with the '#' one-time prefix. */
    singleBind: boolean;
    /** Document offset of `expression[index]` (`index === expression.length` maps the end). */
    toDocument: (index: number) => number;
    /** Document span of the whole binding / entry, for diagnostics about the expression as a whole. */
    start: number;
    end: number;
}

type ExpressionVisitor = (compiled: CompiledExpression) => void;

/** Called by checkCompiles with the compiled expression and the index in `text` where it starts. */
type CompiledCallback = (expression: string, statements: boolean, singleBind: boolean, indexInText: number) => void;

/**
 * Compile one expression the way `ExpressionDetails` + `ExpressionExecutor`
 * would and report what fails. `text` is the value as the handler hands it to
 * `ExpressionDetails.create` (prefix included); '@' constants are quoted by
 * the runtime and always compile. `onCompiled` receives every expression the
 * runtime ends up running.
 */
function checkCompiles(text: string, start: number, end: number, handlerName: string,
                       entrySeparatorHint: boolean, diagnostics: TemplateDiagnostic[], note: string = '',
                       onCompiled?: CompiledCallback): void {
    const trimmed = text.trim();
    if (trimmed.startsWith('@')) {
        return;
    }

    const singleBind = trimmed.startsWith('#');
    const afterPrefix = singleBind ? trimmed.substring(1) : trimmed;
    const expression = afterPrefix.trim();
    const result = compileExpression(expression);

    if ((result.kind !== 'error') && (onCompiled !== undefined)) {
        const indexInText = (text.length - text.trimStart().length) + (singleBind ? 1 : 0) +
                            (afterPrefix.length - afterPrefix.trimStart().length);
        onCompiled(expression, result.kind === 'statements', singleBind, indexInText);
    }

    if (result.kind === 'error') {
        // `{a: x, b: y}` / `color: x, width: y` — a ',' where the handler
        // expects ';' folds the next entry into this expression.
        const hint = entrySeparatorHint && /,\s*[\w$-]+\s*:/.test(maskNonCode(expression))
            ? ` '${handlerName}' entries are separated by ';', not ','.`
            : '';
        diagnostics.push({
            start,
            end,
            message: `Expression '${expression}' does not compile (${result.reason}) — the runtime logs "expression … compilation error" and the binding is dead.${hint}${note}`,
            severity: TemplateDiagnosticSeverity.Error,
        });
    } else if ((result.kind === 'statements') && !STATEMENT_HANDLERS.has(handlerName)) {
        diagnostics.push({
            start,
            end,
            message: `Expression '${expression}' is not a single expression (${result.reason}) — the runtime falls back to running it as multiple statements, so '${handlerName}' always receives undefined. If the parts are split with ';', join them with the comma operator (',') instead.${note}`,
            severity: TemplateDiagnosticSeverity.Error,
        });
    }
}

/**
 * True when the binding reaches an expression-evaluating handler at all —
 * the shapes `checkBindingShape` reports as dropped or inert (non-prefix
 * handler with a suffix, empty value, prefix handler without its suffix,
 * '%' outside nb-container) never compile anything, and
 * their own diagnostic already explains why.
 */
function reachesExpressionHandler(binding: TemplateAttribute): boolean {
    const handler = getHandlerInfo(binding.baseName);
    if (handler === undefined) return false;
    if (!handler.isPrefix && binding.suffix !== undefined) return false;
    if (handler.isPrefix && binding.baseName !== 'nb-repeat' && !binding.suffix) return false;
    if (binding.value.trim().length === 0) return false;
    if (binding.expressionPrefix === undefined && binding.expression.trimStart().startsWith('%')) return false;
    return true;
}

/**
 * An attribute value as the runtime receives it: the browser decodes
 * character references (`&amp;&amp;` → `&&`, `&quot;` → `"`) before any
 * handler sees the text, so expressions must be compiled and split in
 * decoded form. `offsets[i]` is the raw-value offset of decoded char `i`;
 * one extra trailing entry maps the end of the text.
 */
interface DecodedValue {
    text: string;
    offsets: number[];
}

const NAMED_CHARACTER_REFERENCES: ReadonlyMap<string, string> = new Map([
    ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', '\''], ['nbsp', '\u00a0'],
]);

/**
 * Decode the character references an expression realistically contains —
 * numeric (`&#38;`, `&#x26;`) and the named ones above, each terminated by
 * ';'. Anything else stays verbatim, which is also what the browser does
 * with an unknown name.
 */
function decodeAttributeValue(raw: string): DecodedValue {
    let text = '';
    const offsets: number[] = [];
    const reference = /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/y;

    let index = 0;
    while (index < raw.length) {
        if (raw[index] === '&') {
            reference.lastIndex = index;
            const match = reference.exec(raw);
            if (match !== null) {
                let decoded: string | undefined;
                try {
                    if (match[1] !== undefined) {
                        decoded = String.fromCodePoint(parseInt(match[1], 10));
                    } else if (match[2] !== undefined) {
                        decoded = String.fromCodePoint(parseInt(match[2], 16));
                    } else {
                        decoded = NAMED_CHARACTER_REFERENCES.get(match[3]);
                    }
                } catch {
                    decoded = undefined;    // out-of-range code point: keep it verbatim
                }

                if (decoded !== undefined) {
                    for (let k = 0; k < decoded.length; k++) {
                        text += decoded[k];
                        offsets.push(index);
                    }
                    index += match[0].length;
                    continue;
                }
            }
        }

        text += raw[index];
        offsets.push(index);
        index++;
    }
    offsets.push(raw.length);

    return { text, offsets };
}

/**
 * Compile every evaluated expression like the runtime and check the entry
 * structure nb-class / nb-style parse at construction:
 * - nb-class: '{…}' is the conditional form (`name: expr` entries), '[…]' the
 *   array form (one expression per entry), anything else one simple
 *   expression. The detection runs on the raw value, so a leading prefix
 *   means simple (checkBindingShape reports the bracket case).
 * - nb-style: always `prop: expr` entries; a camelCase property name is
 *   passed to `setProperty` verbatim and silently ignored (framework L-38).
 * - nb-container: '@Name' / '%slot' are names, not expressions.
 */
function checkExpressions(parsed: ParsedTemplate, diagnostics: TemplateDiagnostic[], visitor?: ExpressionVisitor): void {
    // `allBindings` (not the elements' nbAttributes) so `{{ }}` interpolations,
    // which belong to no element, are compiled too.
    const owners = new Map<TemplateAttribute, TemplateElement>();
    for (const el of parsed.elements) {
        for (const attr of el.nbAttributes) {
            owners.set(attr, el);
        }
    }

    for (const binding of parsed.allBindings) {
        if (!reachesExpressionHandler(binding)) continue;

        // A {{ }} interpolation reaches the runtime through the posthtml
        // plugin, which writes it into nb-value with every '"' turned into
        // "'" (raw text, before the browser decodes references) — compile
        // what actually runs. Same length, so offsets are unaffected.
        const isInterpolation = parsed.text.startsWith('{{', binding.nameSpan.start);
        const rawValue = isInterpolation ? binding.value.split('"').join('\'') : binding.value;
        const note = (isInterpolation && binding.value.includes('"'))
            ? ` (The {{ }} interpolation plugin turns every '"' into "'" — use '\\'' or \`…\` inside {{ }} instead.)`
            : '';

        const value = decodeAttributeValue(rawValue);
        // decoded-text index → absolute document offset
        const at = (index: number) => binding.valueSpan.start + value.offsets[index];
        const element = owners.get(binding);

        // Callback forwarding a compiled expression of some text (whose index
        // i sits at document offset textAt(i)) to the visitor.
        const visit: VisitFactory = (textAt, start, end) =>
            (visitor === undefined) ? undefined : (expression, statements, singleBind, indexInText) => visitor({
                binding, element, expression, statements, singleBind, start, end,
                toDocument: index => textAt(indexInText + index),
            });

        if (binding.baseName === 'nb-class' && binding.expressionPrefix === undefined) {
            checkClassEntries(element, binding, value.text, at, diagnostics, visit);
        } else if (binding.baseName === 'nb-class' && isBracketForm(binding.expression)) {
            continue;   // checkBindingShape already reports the prefixed array/conditional form
        } else if (binding.baseName === 'nb-style') {
            checkStyleEntries(binding, value.text, at, diagnostics, visit);
        } else if (EXPRESSION_VALUE_HANDLERS.has(binding.baseName) ||
                   ((binding.baseName === 'nb-container') && (binding.expressionPrefix !== '%'))) {
            checkCompiles(value.text, binding.valueSpan.start, binding.valueSpan.end, binding.baseName, false, diagnostics, note,
                          visit(at, binding.valueSpan.start, binding.valueSpan.end));
        }
    }
}

/** nb-class array ('[…]') or conditional ('{…}') form — the bracket test the Classes handler runs. */
function isBracketForm(expression: string): boolean {
    const trimmed = expression.trim();
    return (trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'));
}

/** Builds the checkCompiles callback for an expression whose text index i sits at document offset textAt(i). */
type VisitFactory = (textAt: (index: number) => number, start: number, end: number) => CompiledCallback | undefined;

/**
 * Document-offset mapper for the text of one split entry. Entry text equals
 * its source slice unless an escaped separator ('\;') lost its backslash —
 * then offsets are not recoverable per character and everything maps to the
 * entry start (diagnostics then fall back to the entry span).
 */
function entryTextAt(entry: ValueEntry, innerStart: number, at: (index: number) => number): (index: number) => number {
    return (entry.end - entry.start === entry.text.length)
        ? index => at(innerStart + entry.start + index)
        : () => at(innerStart + entry.start);
}

/** `'a-b'`, `"a-b"` or `` `a-b` `` — a key written as a JS string literal. */
function isQuotedKey(key: string): boolean {
    return (key.length >= 2) && /^(['"`]).*\1$/s.test(key);
}

function checkClassEntries(el: TemplateElement | undefined, binding: TemplateAttribute, value: string, at: (index: number) => number,
                           diagnostics: TemplateDiagnostic[], visit: VisitFactory): void {
    const trimmed = value.trim();
    const trimmedStart = value.length - value.trimStart().length;

    const pushOnValue = (message: string) => diagnostics.push({
        start: binding.valueSpan.start,
        end: binding.valueSpan.end,
        message,
        severity: TemplateDiagnosticSeverity.Error,
    });

    const isConditional = trimmed.startsWith('{') && trimmed.endsWith('}');
    const isArray = trimmed.startsWith('[') && trimmed.endsWith(']');
    if (!isConditional && !isArray) {
        checkCompiles(value, binding.valueSpan.start, binding.valueSpan.end, binding.baseName, false, diagnostics, '',
                      visit(at, binding.valueSpan.start, binding.valueSpan.end));
        return;
    }

    // Entry indexes are relative to the text between the brackets.
    const innerStart = trimmedStart + 1;
    const entries = splitValueEntries(trimmed.substring(1, trimmed.length - 1), ';', '\\');

    if (isArray) {
        if (entries.length === 0) {
            pushOnValue(`'nb-class' array '${trimmed}' has no entries — the runtime logs "class array expression … has an empty value." and applies no classes.`);
        }
        for (const entry of entries) {
            const entryStart = at(innerStart + entry.start);
            const entryEnd = at(innerStart + entry.end);
            checkCompiles(entry.text, entryStart, entryEnd, binding.baseName, true, diagnostics, '',
                          visit(entryTextAt(entry, innerStart, at), entryStart, entryEnd));
        }
        return;
    }

    if (entries.length === 0) {
        pushOnValue(`'nb-class' condition set '${trimmed}' is empty — the runtime logs "class condition expression … has an empty condition set." and applies no classes.`);
        return;
    }

    // Classes written in the element's own class attribute are snapshotted
    // at construction and protected: a conditional key naming one is
    // rejected (framework R8-5).
    const staticClassNames = new Set((el?.allAttributes.get('class')?.value ?? '').split(/\s+/).filter(c => c.length > 0));
    const bound = new Set<string>();

    for (const entry of entries) {
        const entryStart = at(innerStart + entry.start);
        const entryEnd = at(innerStart + entry.end);
        const pushOnEntry = (message: string) => diagnostics.push({
            start: entryStart,
            end: entryEnd,
            message,
            severity: TemplateDiagnosticSeverity.Error,
        });

        const separatorIndex = entry.text.indexOf(':');
        if (separatorIndex <= 0) {
            pushOnEntry(`'${entry.text}' is not a 'class-name: condition' entry — the runtime logs "incorrect conditional class expression" and skips it. Separate entries with ';' (escape a literal ';' as '\\;').`);
            continue;
        }

        // (Entries arrive trimmed, so a name before ':' is never empty — the
        // runtime's "class name can't be empty." branch is unreachable.)
        const className = entry.text.substring(0, separatorIndex).trim();
        // Keys are taken verbatim (only trimmed): a quoted key toggles a class
        // whose name includes the quotes — DOMTokenList accepts it, no
        // stylesheet ever matches it, nothing is logged.
        if (isQuotedKey(className)) {
            pushOnEntry(`Class key ${className} is taken literally — the runtime toggles a class named ${className}, quotes included, which no stylesheet matches (nothing is logged). 'nb-class' keys need no quotes, even with '-': write '{${className.slice(1, -1)}: …}'.`);
        }
        // Same order as ConditionExpressionData: the duplicate check sees
        // only names that were actually bound, so a repeated static name is
        // reported as static both times.
        if (bound.has(className)) {
            pushOnEntry(`Class '${className}' is already bound earlier in this 'nb-class' — the runtime keeps the first entry and logs "duplicate class name (${className}) found.".`);
            continue;
        }
        if (staticClassNames.has(className)) {
            pushOnEntry(`Class '${className}' is written in this element's 'class' attribute — the runtime never lets 'nb-class' remove an authored class, logs "conditional class expression can't mutate static (${className}) class." and skips this entry.`);
            continue;
        }
        bound.add(className);

        const textAt = entryTextAt(entry, innerStart, at);
        checkCompiles(entry.text.substring(separatorIndex + 1), entryStart, entryEnd, binding.baseName, true, diagnostics, '',
                      visit(index => textAt(separatorIndex + 1 + index), entryStart, entryEnd));
    }
}

function checkStyleEntries(binding: TemplateAttribute, value: string, at: (index: number) => number,
                           diagnostics: TemplateDiagnostic[], visit: VisitFactory): void {
    for (const entry of splitValueEntries(value, ';', '\\')) {
        const entryStart = at(entry.start);
        const entryEnd = at(entry.end);
        const pushOnEntry = (message: string) => diagnostics.push({
            start: entryStart,
            end: entryEnd,
            message,
            severity: TemplateDiagnosticSeverity.Error,
        });

        const separatorIndex = entry.text.indexOf(':');
        if (separatorIndex <= 0) {
            pushOnEntry(`'${entry.text}' is not a 'style-property: value' entry — the runtime logs "incorrect style expression" and skips it. Separate entries with ';' (escape a literal ';' as '\\;').`);
            continue;
        }

        // (Entries arrive trimmed, so the runtime's "style property name
        // can't be empty." branch is unreachable.)
        const propertyName = entry.text.substring(0, separatorIndex).trim();

        // Custom properties ('--myColor') are case-sensitive by spec and
        // valid as written; any other uppercase name is camelCase, which
        // setProperty silently ignores.
        if (isQuotedKey(propertyName)) {
            pushOnEntry(`Style property ${propertyName} reaches style.setProperty() with its quotes, which names no CSS property — this style is silently never applied. Write '${propertyName.slice(1, -1)}: …' without quotes.`);
        } else if (!propertyName.startsWith('--') && /[A-Z]/.test(propertyName)) {
            const kebabName = propertyName.replace(/[A-Z]/g, ch => '-' + ch.toLowerCase());
            pushOnEntry(`'${propertyName}' is passed to style.setProperty() verbatim, which accepts only kebab-case CSS names — this style is silently never applied. Write '${kebabName}'.`);
        }

        const textAt = entryTextAt(entry, 0, at);
        checkCompiles(entry.text.substring(separatorIndex + 1), entryStart, entryEnd, binding.baseName, true, diagnostics, '',
                      visit(index => textAt(separatorIndex + 1 + index), entryStart, entryEnd));
    }
}

// ---- Scope check (bare names) ----

/** Parameters each handler injects into its own expression (Events / Bound → ExpressionExecParamsHelper). */
const HANDLER_INJECTED_PARAMS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
    ['nb-event', 'nb-bound'].map(name => [name, new Set((getHandlerInfo(name)?.injectedParams ?? []).map(p => p.name))]));

/** Every handler-injected name → the handlers that inject it. */
const HANDLER_PARAM_OWNERS: ReadonlyMap<string, string[]> = (() => {
    const owners = new Map<string, string[]>();
    for (const [handler, names] of HANDLER_INJECTED_PARAMS) {
        for (const name of names) {
            owners.set(name, [...(owners.get(name) ?? []), handler]);
        }
    }
    return owners;
})();

const REPEAT_PARAM_NAMES = ['item', 'index', 'count'] as const;

/** Where a repeat-injected name comes from. */
interface RepeatName {
    attr: TemplateAttribute;
    element: TemplateElement;
    /** Which of the repeat's three parameters the name is. */
    param: typeof REPEAT_PARAM_NAMES[number];
}

/** A read of a repeat parameter whose value can change under a reused row: `name` as the expression wrote it. */
interface StaleRead {
    name: string;
    source: RepeatName;
    /** The nb-var the expression read, when the parameter reached it through one. */
    via?: string;
}

/** The names a binding's expressions can read besides globals and transformers. */
interface BindingScope {
    /** Runtime names of the enclosing repeats' params (innermost wins). */
    repeatNames: Map<string, RepeatName>;
    /** nb-var locals the runtime creates, with the attribute that declares each. */
    localVars: Map<string, TemplateAttribute>;
    /** Parameters this binding's own handler injects (nb-event / nb-bound). */
    injected: ReadonlySet<string>;
    /** Runtime prefixes of the prefixed repeats in scope (for the bare 'item' hint). */
    prefixes: string[];
}

/**
 * Mirror of what a binding's compiled function receives as parameters:
 * - the params of every enclosing nb-repeat, the binding's own element
 *   included — but not for that element's nb-repeat expression itself, which
 *   runs before its params exist. Only the first nb-repeat of an element
 *   counts (L-20), and a repeat whose prefix the runtime refuses (invalid
 *   identifier, transformer collision) injects nothing. The runtime prefix
 *   is the browser-lowercased suffix + 'Item' / 'Index' / 'Count';
 * - the nb-var locals `getAllLocalVars` gates per consumer, minus names
 *   the runtime refuses for a transformer collision. On an nb-var binding
 *   every sibling var counts — reading one too early is reported by the
 *   evaluation-order check;
 * - the parameters nb-event / nb-bound inject into their own expression.
 */
function computeBindingScope(parsed: ParsedTemplate, binding: TemplateAttribute, element: TemplateElement | undefined,
                             transformerNames: ReadonlySet<string>, transformerFunctionNames: ReadonlySet<string>): BindingScope {
    const repeatNames = new Map<string, RepeatName>();
    const prefixes: string[] = [];

    for (let current = element ?? findEnclosingElement(parsed, binding.nameSpan.start); current; current = current.parent) {
        const repeat = current.nbAttributes.find(a => a.baseName === 'nb-repeat');
        if ((repeat === undefined) || (repeat === binding)) continue;

        let names: string[];
        if (repeat.suffix === undefined) {
            names = [...REPEAT_PARAM_NAMES];
        } else {
            const prefix = repeat.suffix.toLowerCase();
            names = ['Item', 'Index', 'Count'].map(p => prefix + p);
            if (!isValidIdentifier(prefix) || names.some(n => transformerFunctionNames.has(n))) continue;
            prefixes.push(prefix);
        }
        names.forEach((name, i) => {
            if (!repeatNames.has(name)) {
                repeatNames.set(name, { attr: repeat, element: current, param: REPEAT_PARAM_NAMES[i] });
            }
        });
    }

    const localVars = new Map<string, TemplateAttribute>();
    for (const { varName, attr } of getAllLocalVars(parsed, binding.nameSpan.start, binding)) {
        if (!transformerNames.has(varName.toLowerCase()) && !localVars.has(varName)) {
            localVars.set(varName, attr);
        }
    }
    if ((binding.baseName === 'nb-var') && (element !== undefined)) {
        for (const attr of element.nbAttributes) {
            if ((attr.baseName === 'nb-var') && attr.suffix) {
                const varName = kebabToCamelCase(attr.suffix);
                if (!RESERVED_CONTEXT_NAMES.has(varName.toLowerCase()) && !transformerNames.has(varName.toLowerCase())) {
                    localVars.set(varName, attr);
                }
            }
        }
    }

    return {
        repeatNames,
        localVars,
        injected: HANDLER_INJECTED_PARAMS.get(binding.baseName) ?? new Set<string>(),
        prefixes,
    };
}

/**
 * Handlers whose '#' means something else than "freeze this value": nb-event
 * ('#' = run once, then unsubscribe), nb-bound (always single-bind, see the
 * nb-bound row-reuse check), nb-repeat (its own expression is outside its scope).
 */
const NON_FREEZING_SINGLE_BIND: ReadonlySet<string> = new Set(['nb-event', 'nb-bound', 'nb-repeat']);

/**
 * Resolve every bare name a compiled expression reads, the way the runtime's
 * `new Function(<transformers>, … function(<params>) …)` does (gaps G1, G3, G6):
 * - a name injected only into another handler (`nativeElement` in nb-value),
 *   or a repeat parameter outside any repeat that injects it: Error — no
 *   runtime state creates it, every evaluation throws a ReferenceError
 *   (`event` falls back to the deprecated `window.event` instead);
 * - a name that differs only in case from one in scope (`fillChoiceItem`
 *   while `nb-repeat:fillChoice` injects `fillchoiceItem`, the browser having
 *   lowercased the attribute): Error naming the working spelling;
 * - a class member name that is also a lowercase browser global (`close()`,
 *   `name`): Warning — the bare name reads `window`, never `this`;
 * - any other name that is no global of TypeScript's ES / DOM libs: Warning
 *   (the app or a library may define the global / transformer itself).
 * Name checks need a TS association: a template without one may be a
 * `$Template` injected into another template's repeat / var scope.
 *
 * Independent of the association, reads of a repeat's params by
 * - nb-bound: Warning — it runs once per element, and nb-repeat reuses its
 *   elements by index, so it never sees a later item;
 * - a '#' expression: Information — frozen at the item the row element held
 *   when the value first resolved.
 * Only reads that can go stale count: item and count, an index used as a
 * lookup key (`this.rows[index]`, `this.rows.at(index)`), and an nb-var
 * computed from one of those. nb-repeat keeps each element at its position
 * and binds the element at position i as index i — the first, itemless pass
 * over an empty collection included (it already reads 0, and that element
 * becomes row 0) — so any other read of an index cannot go stale (pinned by
 * the framework's tests/RepeatIndexStability.spec.ts). An index passed to
 * some other call (`this.labelFor(index)`) is taken as not a lookup.
 */
function createScopeCheck(parsed: ParsedTemplate, associations: TemplateAssociation[],
                          transformerNames: ReadonlySet<string>, transformerFunctionNames: ReadonlySet<string>,
                          diagnostics: TemplateDiagnostic[]): ExpressionVisitor {
    const catalog = getGlobalNameCatalog();
    const checksNames = associations.length > 0;
    const memberNames = new Set(associations.flatMap(a => a.members.map(m => m.name)));
    const classNames = associations.map(a => a.className).join(' | ');

    const scopes = new Map<TemplateAttribute, BindingScope>();
    const boundReported = new Set<TemplateAttribute>();

    const scopeOf = (binding: TemplateAttribute, element: TemplateElement | undefined): BindingScope => {
        let scope = scopes.get(binding);
        if (scope === undefined) {
            scope = computeBindingScope(parsed, binding, element, transformerNames, transformerFunctionNames);
            scopes.set(binding, scope);
        }
        return scope;
    };

    // The reads among `ids` that can go stale under a reused row (see above).
    const staleReadsOf = (ids: FreeIdentifier[], scope: BindingScope): StaleRead[] => ids.flatMap(id => {
        const varAttr = scope.localVars.get(id.name);
        if (varAttr !== undefined) {
            return staleReadsOfVar(varAttr).map(r => ({ ...r, via: id.name }));
        }
        if (scope.injected.has(id.name) || transformerFunctionNames.has(id.name)) return [];
        const source = scope.repeatNames.get(id.name);
        return ((source !== undefined) && ((source.param !== 'index') || id.inLookupKey)) ? [{ name: id.name, source }] : [];
    });

    // The stale reads an nb-var's value is computed from (memoized; a var
    // reading itself, or a cycle, adds nothing).
    const varReads = new Map<TemplateAttribute, StaleRead[]>();
    const staleReadsOfVar = (attr: TemplateAttribute): StaleRead[] => {
        let reads = varReads.get(attr);
        if (reads !== undefined) return reads;
        varReads.set(attr, []);
        reads = [];
        const text = decodeAttributeValue(attr.value).text.trim();
        if (!text.startsWith('@')) {
            const expression = (text.startsWith('#') ? text.substring(1) : text).trim();
            const result = compileExpression(expression);
            const ids = (result.kind === 'error') ? undefined : collectFreeIdentifiers(expression, result.kind === 'statements');
            if (ids !== undefined) {
                const element = parsed.elements.find(el => el.nbAttributes.includes(attr));
                reads = staleReadsOf(ids, scopeOf(attr, element)).map(r => ({ name: r.name, source: r.source }));
            }
        }
        varReads.set(attr, reads);
        return reads;
    };

    // `'item'`, `'label' (from 'item')` — the names as the expression wrote them.
    const describe = (reads: StaleRead[]): string => {
        const roots = new Map<string, Set<string>>();
        for (const r of reads) {
            const key = r.via ?? r.name;
            if (!roots.has(key)) roots.set(key, new Set());
            if (r.via !== undefined) roots.get(key)!.add(`'${r.name}'`);
        }
        return [...roots].map(([key, from]) => (from.size > 0) ? `'${key}' (from ${[...from].join(', ')})` : `'${key}'`).join(', ');
    };

    const resolve = (name: string, scope: BindingScope): { message: string; severity: TemplateDiagnosticSeverity } | undefined => {
        const injectingHandlers = HANDLER_PARAM_OWNERS.get(name);
        if (injectingHandlers !== undefined) {
            const where = injectingHandlers.map(h => `'${h}'`).join(' and ');
            return {
                message: name === 'event'
                    ? `'event' is injected only into ${where} expressions — here it is the browser's deprecated 'window.event', which is undefined outside an event dispatch.`
                    : `'${name}' is injected only into ${where} expressions — here it is not defined, and the runtime throws a ReferenceError on every evaluation.`,
                severity: TemplateDiagnosticSeverity.Error,
            };
        }

        if ((REPEAT_PARAM_NAMES as ReadonlyArray<string>).includes(name)) {
            const prefixed = scope.prefixes.map(p => `'${p}${name.charAt(0).toUpperCase()}${name.substring(1)}'`);
            return {
                message: `'${name}' is a repeat parameter but this element is not inside an 'nb-repeat' scope that injects it — it is not defined here, and the runtime throws a ReferenceError on every evaluation.` +
                         (prefixed.length > 0 ? ` The prefixed repeat in scope injects ${prefixed.join(' / ')} instead.` : '') +
                         (memberNames.has(name) ? ` Did you mean 'this.${name}'?` : ''),
                severity: TemplateDiagnosticSeverity.Error,
            };
        }

        if ((catalog?.all.has(name) ?? false) || GLOBAL_SCOPE_NAMES.has(name)) {
            if (memberNames.has(name) && (catalog?.windowOnly.has(name) ?? false)) {
                return {
                    message: `'${name}' here is the browser global 'window.${name}', not the '${classNames}' member — a bare name never reads the context. Write 'this.${name}'.`,
                    severity: TemplateDiagnosticSeverity.Warning,
                };
            }
            return undefined;
        }

        const lower = name.toLowerCase();
        const sameButCase = [...scope.repeatNames.keys(), ...scope.localVars.keys(), ...scope.injected].find(n => n.toLowerCase() === lower);
        if (sameButCase !== undefined) {
            const source = scope.repeatNames.get(sameButCase)?.attr ?? scope.localVars.get(sameButCase);
            return {
                message: (source !== undefined)
                    ? `'${name}' is not defined — the browser lowercases attribute names, so '${source.fullName}' provides '${sameButCase}'. Write '${sameButCase}'; '${name}' throws a ReferenceError on every evaluation.`
                    : `'${name}' is not defined — the injected parameter is spelled '${sameButCase}'. '${name}' throws a ReferenceError on every evaluation.`,
                severity: TemplateDiagnosticSeverity.Error,
            };
        }

        if (catalog === undefined) {
            return undefined;   // no global catalog: an unknown name may be a global after all
        }

        return {
            message: `'${name}' is not defined here — it is no repeat or 'nb-var' name, injected parameter, known @Transformer or browser global, so the runtime throws a ReferenceError on every evaluation.` +
                     (memberNames.has(name)
                         ? ` Did you mean 'this.${name}'?`
                         : ` If the app defines a global '${name}' or a library registers it as a transformer, ignore this.`),
            severity: TemplateDiagnosticSeverity.Warning,
        };
    };

    return compiled => {
        const freeIdentifiers = collectFreeIdentifiers(compiled.expression, compiled.statements);
        if (freeIdentifiers === undefined) return;

        const scope = scopeOf(compiled.binding, compiled.element);

        const spanOf = (id: FreeIdentifier): { start: number; end: number } => {
            const start = compiled.toDocument(id.start);
            const end = compiled.toDocument(id.end);
            return (end > start) ? { start, end } : { start: compiled.start, end: compiled.end };
        };

        const reported = new Set<string>();

        for (const id of freeIdentifiers) {
            if (!checksNames || reported.has(id.name)) continue;
            if (scope.localVars.has(id.name) || scope.injected.has(id.name) || transformerFunctionNames.has(id.name) || scope.repeatNames.has(id.name)) continue;

            const problem = resolve(id.name, scope);
            if (problem !== undefined) {
                reported.add(id.name);
                diagnostics.push({ ...spanOf(id), ...problem });
            }
        }

        const binding = compiled.binding;
        const checksBound = (binding.baseName === 'nb-bound') && !boundReported.has(binding);
        if (!checksBound && !(compiled.singleBind && !NON_FREEZING_SINGLE_BIND.has(binding.baseName))) return;

        const staleReads = staleReadsOf(freeIdentifiers, scope);
        if (staleReads.length === 0) return;
        const names = describe(staleReads);

        if (checksBound) {
            boundReported.add(binding);
            const onRepeatedElement = staleReads.some(r => r.source.element === compiled.element);
            diagnostics.push({
                start: binding.nameSpan.start,
                end: binding.nameSpan.end,
                message: onRepeatedElement
                    ? `'nb-bound' runs once per element, and this is the repeated element itself: it read ${names} when the element was first bound — undefined if the collection started empty — and nb-repeat reuses its elements by index, so it never sees a later item. Bind per-item data with a regular binding ('nb-attr', 'nb-prop', 'nb-value', …) instead.`
                    : `'nb-bound' runs once per element: this row read ${names} when it was created, and nb-repeat reuses its rows by index, so after the collection changes this handler never sees the row's new item. Bind per-item data with a regular binding ('nb-attr', 'nb-prop', 'nb-value', …) instead.`,
                severity: TemplateDiagnosticSeverity.Warning,
            });
        } else {
            diagnostics.push({
                start: compiled.start,
                end: compiled.end,
                message: `'#' freezes this value at its first non-undefined result, per element — and nb-repeat reuses its elements by index, so after the collection changes this row keeps the value computed from ${names} of the item it held first. Drop the '#' if the collection can change.`,
                severity: TemplateDiagnosticSeverity.Information,
            });
        }
    };
}

// ---- Entity references ----

/**
 * Names the runtime looks up in its registries (case-insensitively, like
 * `BasedEntity.has`) at construction / first commit:
 * - nb-container="@Name": "Container with name 'Name' not found." (a '%'
 *   route slot or a computed name is not checked);
 * - nb-aspect:name: "aspect with 'name' name not found.";
 * - nb-template="@name": "template '@name' not found.".
 * Only classes the analyzer saw count — an entity registered by a library in
 * node_modules is invisible here, so these are Information, not Warning. A
 * `$Template(<computed name>, …)` anywhere in the project (e.g. a loop over
 * an icon map) makes the template names unknowable: no template check then.
 */
function checkEntityReferences(parsed: ParsedTemplate, analyzer: DecoratorAnalyzer,
                               diagnostics: TemplateDiagnostic[]): void {
    const namesOf = (type: 'container' | 'aspect' | 'template') =>
        new Set(analyzer.getEntitiesByType(type).map(e => e.name.toLowerCase()));

    const containerNames = namesOf('container');
    const aspectNames = namesOf('aspect');
    const templateNames = namesOf('template');
    const checksTemplates = !analyzer.hasComputedTemplateRegistrations();

    const libraryNote = 'If a library registers it, ignore this.';

    for (const binding of parsed.allBindings) {
        if (!reachesExpressionHandler(binding) && (binding.baseName !== 'nb-aspect')) continue;

        if ((binding.baseName === 'nb-container') && (binding.expressionPrefix === '@')) {
            const name = binding.expression.trim();
            if ((name.length > 0) && !containerNames.has(name.toLowerCase())) {
                diagnostics.push({
                    start: binding.valueSpan.start,
                    end: binding.valueSpan.end,
                    message: `No @Container named '${name}' is registered in this project — the runtime logs "Container with name '${name}' not found." and renders the fallback view. ${libraryNote}`,
                    severity: TemplateDiagnosticSeverity.Information,
                });
            }
        } else if ((binding.baseName === 'nb-aspect') && binding.suffix && (binding.extraSuffix === undefined)) {
            const name = binding.suffix.toLowerCase();
            if (!aspectNames.has(name)) {
                diagnostics.push({
                    start: binding.nameSpan.start,
                    end: binding.nameSpan.end,
                    message: `No @Aspect named '${name}' is registered in this project — the runtime logs "aspect with '${name}' name not found." and attaches nothing. ${libraryNote}`,
                    severity: TemplateDiagnosticSeverity.Information,
                });
            }
        } else if (checksTemplates && (binding.baseName === 'nb-template') && (binding.expressionPrefix === '@') &&
                   (binding.suffix === undefined)) {
            // Attributes trims the value; the handler then takes everything
            // after '@' verbatim ('@ card' looks up ' card').
            const name = binding.value.trim().substring(1);
            if ((name.length > 0) && !templateNames.has(name.toLowerCase())) {
                diagnostics.push({
                    start: binding.valueSpan.start,
                    end: binding.valueSpan.end,
                    message: `No $Template named '${name}' is registered in this project — the runtime logs "template '@${name}' not found." and injects nothing. ${libraryNote}`,
                    severity: TemplateDiagnosticSeverity.Information,
                });
            }
        }
    }
}

// ---- Template-created members ----

/** `this.<name>` as an assignment target: `=` or any compound assignment (not `==` / `===` / `=>`). */
const THIS_MEMBER_ASSIGNMENT = /(?<![\w$.])this\s*\.\s*([A-Za-z_$][\w$]*)\s*(?:\*\*|<<|>>>|>>|&&|\|\||\?\?|[-+*/%&|^])?=(?![=>])/g;

/** `this.<name>++` / `this.<name>--` */
const THIS_MEMBER_POSTFIX_UPDATE = /(?<![\w$.])this\s*\.\s*([A-Za-z_$][\w$]*)\s*(?:\+\+|--)/g;

/** `++this.<name>` / `--this.<name>` */
const THIS_MEMBER_PREFIX_UPDATE = /(?:\+\+|--)\s*this\s*\.\s*([A-Za-z_$][\w$]*)(?![\w$])/g;

/**
 * Root members the template assigns anywhere in its evaluated bindings —
 * typically an nb-event handler keeping UI state (`this._dragIndex = index`).
 * A plain assignment creates the property on the context at runtime, so the
 * class not declaring it is not a mistake. Only the ROOT member counts:
 * `this.a.b = 1` writes into an existing `a`, it does not create it.
 * Scanned on masked code, so text in string literals / comments never counts.
 */
function collectTemplateAssignedMembers(parsed: ParsedTemplate): Set<string> {
    const names = new Set<string>();

    for (const binding of parsed.allBindings) {
        if (!binding.expression || !isEvaluatedBinding(binding)) continue;

        const code = maskNonCode(binding.expression);
        for (const pattern of [THIS_MEMBER_ASSIGNMENT, THIS_MEMBER_POSTFIX_UPDATE, THIS_MEMBER_PREFIX_UPDATE]) {
            pattern.lastIndex = 0;
            let match: RegExpExecArray | null;
            while ((match = pattern.exec(code)) !== null) {
                names.add(match[1]);
            }
        }
    }

    return names;
}

// ---- Identifier helpers ----

/**
 * Collect identifiers declared as arrow-function parameters: bare
 * (`item => …`) and parenthesized (`(item, i) => …`, including typed or
 * defaulted params). Mirrors the semantic-token provider's arrow detection —
 * these names shadow repeat params inside the expression.
 */
function collectArrowParams(code: string): Set<string> {
    const names = new Set<string>();
    let m: RegExpExecArray | null;

    const bareParam = /(?<![.\w$)\]])([A-Za-z_$][\w$]*)\s*=>/g;
    while ((m = bareParam.exec(code)) !== null) {
        names.add(m[1]);
    }

    const parenParams = /\(([^()]*)\)\s*=>/g;
    while ((m = parenParams.exec(code)) !== null) {
        for (const part of m[1].split(',')) {
            const name = part.trim().split(/[\s:=]/, 1)[0];
            if (/^[A-Za-z_$][\w$]*$/.test(name)) {
                names.add(name);
            }
        }
    }

    return names;
}

/**
 * Names that resolve as bare identifiers inside the framework's
 * `new Function` expression bodies even when no parameter provides them:
 * the globals catalog plus the collision-prone bare `window` properties
 * (a var named `name` is the classic — `window.name` always exists).
 * Used to avoid false ReferenceError warnings in the nb-var order check.
 */
const GLOBAL_SCOPE_NAMES = new Set<string>([
    ...getAllGlobalObjects().map(g => g.name),
    ...getAllGlobalFunctions().map(f => f.name),
    ...getAllGlobalConstants().map(c => c.name),
    'name', 'status', 'length', 'self', 'top', 'parent', 'frames', 'closed',
    'opener', 'origin', 'event', 'history', 'location', 'navigator', 'screen',
    'localStorage', 'sessionStorage', 'crypto', 'performance', 'indexedDB',
    'caches', 'customElements', 'globalThis', 'window', 'document',
]);

/**
 * Index of the first value-position occurrence of `name` in `code`, or -1 —
 * an occurrence as a key in an object literal (`{item: 1}`, `{a, item: 2}`)
 * or in nb-class's `;`-separated conditional format (`{active: expr; item: expr}`)
 * names a property/class, not the variable. Ternaries stay value positions:
 * in `cond ? item : other` the char before `item` is `?`. Callers that
 * need a diagnostic range must pass offset-preserving code (maskNonCode),
 * not extractCodeParts output — the latter compacts the string.
 */
function findIdentifierValueIndex(code: string, name: string): number {
    const regex = new RegExp(`(?<![\\w.$])${name}(?![\\w$])`, 'g');
    let m: RegExpExecArray | null;
    while ((m = regex.exec(code)) !== null) {
        const after = code.substring(m.index + name.length).match(/^\s*(.)/)?.[1];
        if (after === ':') {
            const before = code.substring(0, m.index).match(/(\S)\s*$/)?.[1];
            if (before === undefined || before === '{' || before === ',' || before === ';') continue;
        }
        return m.index;
    }
    return -1;
}
