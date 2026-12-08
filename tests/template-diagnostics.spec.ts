import { computeTemplateDiagnostics, TemplateDiagnostic, TemplateDiagnosticSeverity } from '../src/template-diagnostics';
import { parseTemplate } from '../src/template-parser';
import { DecoratorAnalyzer } from '../src/decorator-analyzer';

// The host-independent core shared by the VS Code diagnostics provider and the
// Parcel validator. The provider spec covers the checks that moved here from
// the provider; this spec covers the offset contract and the checks added with
// the move (expression compilation, nb-class / nb-style entries, entity names).

const ENTITIES_SOURCE = `
    import html from './template.html';
    @Container(html)
    class TestContainer { items: string[] = []; name: string = ''; flag: boolean = false; save(): void {} }
    @Container('<p></p>')
    class Details {}
    @Aspect()
    class Tooltip {}
    $Template('card', '<div></div>');
`;

function analyze(source: string = ENTITIES_SOURCE): { analyzer: DecoratorAnalyzer; htmlPath: string } {
    const analyzer = new DecoratorAnalyzer();
    analyzer.analyzeSourceText('/test/container.ts', source);
    return { analyzer, htmlPath: analyzer.getAllAssociations()[0]!.htmlFilePath! };
}

function diagnose(html: string, source?: string): TemplateDiagnostic[] {
    const { analyzer, htmlPath } = analyze(source);
    return computeTemplateDiagnostics(parseTemplate(html), htmlPath, analyzer);
}

/** The source text a diagnostic underlines. */
function underlined(html: string, d: TemplateDiagnostic): string {
    return html.substring(d.start, d.end);
}

function withMessage(diags: TemplateDiagnostic[], fragment: string): TemplateDiagnostic[] {
    return diags.filter(d => d.message.includes(fragment));
}

describe('computeTemplateDiagnostics — offset contract', () => {
    it('reports absolute offsets into the template text', () => {
        const html = '<div>\n  <span nb-value="this.ghost"></span>\n</div>';
        const diags = diagnose(html);
        expect(diags).toHaveLength(1);
        expect(underlined(html, diags[0])).toBe('this.ghost');
        expect(diags[0].severity).toBe(TemplateDiagnosticSeverity.Warning);
    });

    it('returns no diagnostics for a clean template', () => {
        const html = '<ul><li nb-repeat="this.items" nb-value="item" nb-event:click="this.save()"></li></ul>';
        expect(diagnose(html)).toEqual([]);
    });

    it('works without any TS association (template-only checks still run)', () => {
        const analyzer = new DecoratorAnalyzer();
        const html = '<div nb-value="this.a +"></div>';
        const diags = computeTemplateDiagnostics(parseTemplate(html), '/nowhere/x.html', analyzer);
        expect(withMessage(diags, 'does not compile')).toHaveLength(1);
    });
});

describe('computeTemplateDiagnostics — expression compilation', () => {
    it('flags an expression neither compile form accepts', () => {
        const html = '<div nb-value="this.name +"></div>';
        const diags = withMessage(diagnose(html), 'does not compile');
        expect(diags).toHaveLength(1);
        expect(diags[0].message).toContain('SyntaxError');
        expect(underlined(html, diags[0])).toBe('this.name +');
    });

    it('compiles the prefix-stripped expression of a # binding', () => {
        expect(diagnose('<div nb-value="#this.name"></div>')).toEqual([]);
        expect(withMessage(diagnose('<div nb-value="#this.name +"></div>'), 'does not compile')).toHaveLength(1);
    });

    it('never compiles @ constants (the runtime quotes them)', () => {
        expect(diagnose('<div nb-value="@it\'s ( not { code"></div>')).toEqual([]);
    });

    it('decodes character references before compiling, like the browser', () => {
        expect(diagnose('<div nb-if="this.flag &amp;&amp; this.name"></div>')).toEqual([]);
        expect(diagnose('<div nb-if="this.name &#x3E; &quot;a&quot;"></div>')).toEqual([]);
    });

    it('warns when a value handler only compiles as multiple statements', () => {
        const html = '<div nb-value="this.save(); this.name"></div>';
        const diags = withMessage(diagnose(html), 'multiple statements');
        expect(diags).toHaveLength(1);
        expect(diags[0].message).toContain("'nb-value' always receives undefined");
    });

    it('mirrors the runtime body text: a trailing // comment only compiles as statements', () => {
        // `return (x // c);}` swallows the closing paren; `x // c;\nreturn;}` survives.
        expect(withMessage(diagnose('<div nb-value="this.name // label"></div>'), 'multiple statements')).toHaveLength(1);
    });

    it('accepts statement lists on side-effect handlers', () => {
        const html = '<div nb-event:click="this.save(); this.flag = true" nb-exec="this.save(); this.save()" nb-bound="this.save(); this.save()"></div>';
        expect(diagnose(html)).toEqual([]);
    });

    it('still flags a non-compiling statement list on a side-effect handler', () => {
        expect(withMessage(diagnose('<div nb-event:click="this.save(; "></div>'), 'does not compile')).toHaveLength(1);
    });

    it('compiles nb-container expressions but not names or route slots', () => {
        expect(diagnose('<div nb-container="@Details"></div><div nb-container="%main"></div>')).toEqual([]);
        expect(withMessage(diagnose('<div nb-container="this.name +"></div>'), 'does not compile')).toHaveLength(1);
    });

    it('never compiles nb-template, projection or marker values', () => {
        expect(diagnose('<div nb-template="@card"></div><div nb-projection="a b ("></div>')).toEqual([]);
    });

    it('does not double-report bindings the runtime drops before compiling', () => {
        // Each shape has its own diagnostic; a compile error on top would be noise.
        const shapes = [
            '<div nb-value:x="this.name +"></div>',        // suffix on a non-suffix handler
            '<div nb-event="this.save( +"></div>',         // prefix handler without a suffix
            '<div nb-value="%slot +"></div>',              // '%' outside nb-container
            '<div nb-bound="@x +"></div>',                 // '@' on nb-bound
        ];
        for (const html of shapes) {
            expect(withMessage(diagnose(html), 'does not compile')).toEqual([]);
            expect(withMessage(diagnose(html), 'multiple statements')).toEqual([]);
        }
    });

    it('compiles {{ }} interpolations as nb-value bindings', () => {
        const html = '<p>Hello {{ this.name + }}</p>';
        const diags = withMessage(diagnose(html), 'does not compile');
        expect(diags).toHaveLength(1);
    });
});

describe('computeTemplateDiagnostics — nb-class entries', () => {
    it('accepts the conditional, array and simple forms', () => {
        const html = '<div nb-class="{active: this.flag; big: !this.flag}"></div>' +
                     '<div nb-class="[this.name; #this.name]"></div>' +
                     '<div nb-class="this.flag ? \'on\' : \'off\'"></div>';
        expect(diagnose(html)).toEqual([]);
    });

    it("hints at ';' when ',' separates conditional entries", () => {
        const html = '<div nb-class="{active: this.flag, big: !this.flag}"></div>';
        const diags = withMessage(diagnose(html), 'does not compile');
        expect(diags).toHaveLength(1);
        expect(diags[0].message).toContain("entries are separated by ';', not ','");
        expect(underlined(html, diags[0])).toBe('active: this.flag, big: !this.flag');
    });

    it('underlines only the broken entry', () => {
        const html = '<div nb-class="{active: this.flag; big: this.name +}"></div>';
        const diags = withMessage(diagnose(html), 'does not compile');
        expect(diags).toHaveLength(1);
        expect(underlined(html, diags[0])).toBe('big: this.name +');
    });

    it("keeps a ';' inside a string literal in its entry (quote-aware split)", () => {
        expect(diagnose('<div nb-class="{active: this.name === \'a;b\'}"></div>')).toEqual([]);
    });

    it("unescapes '\\;' outside literals", () => {
        // `a\;b` is one entry 'active: this.flag;b' after unescaping → statements, not a split.
        const diags = diagnose('<div nb-class="{active: this.flag\\; this.flag}"></div>');
        expect(withMessage(diags, 'multiple statements')).toHaveLength(1);
        expect(withMessage(diags, 'not a \'class-name: condition\' entry')).toEqual([]);
    });

    it('flags a conditional entry without a class name separator', () => {
        const html = '<div nb-class="{active: this.flag; this.name}"></div>';
        const diags = withMessage(diagnose(html), "is not a 'class-name: condition' entry");
        expect(diags).toHaveLength(1);
        expect(underlined(html, diags[0])).toBe('this.name');
    });

    it('reports a missing class name as a malformed entry (runtime: firstSeparatorIndex > 0)', () => {
        expect(withMessage(diagnose('<div nb-class="{ : this.flag}"></div>'), "is not a 'class-name: condition' entry"))
            .toHaveLength(1);
    });

    it('flags a duplicate class key (first wins)', () => {
        const html = '<div nb-class="{active: this.flag; active: !this.flag}"></div>';
        const diags = withMessage(diagnose(html), 'already bound');
        expect(diags).toHaveLength(1);
        expect(underlined(html, diags[0])).toBe('active: !this.flag');
    });

    it('flags a conditional key naming an authored class, every time', () => {
        const html = '<div class="card active" nb-class="{active: this.flag; active: !this.flag}"></div>';
        const diags = diagnose(html);
        expect(withMessage(diags, "can't mutate static (active) class")).toHaveLength(2);
        expect(withMessage(diags, 'already bound')).toEqual([]);
    });

    it('flags empty array and condition sets', () => {
        expect(withMessage(diagnose('<div nb-class="[ ; ]"></div>'), 'has no entries')).toHaveLength(1);
        expect(withMessage(diagnose('<div nb-class="{ }"></div>'), 'is empty')).toHaveLength(1);
    });

    it('maps entry spans through decoded character references', () => {
        const html = '<div nb-class="{a: this.flag &amp;&amp; this.flag; b: this.name +}"></div>';
        const diags = withMessage(diagnose(html), 'does not compile');
        expect(diags).toHaveLength(1);
        expect(underlined(html, diags[0])).toBe('b: this.name +');
    });
});

describe('computeTemplateDiagnostics — nb-style entries', () => {
    it('accepts kebab-case and custom properties', () => {
        expect(diagnose('<div nb-style="background-color: this.name; --accentColor: this.name"></div>')).toEqual([]);
    });

    it('flags a camelCase property name (setProperty ignores it silently)', () => {
        const html = '<div nb-style="backgroundColor: this.name"></div>';
        const diags = withMessage(diagnose(html), 'kebab-case');
        expect(diags).toHaveLength(1);
        expect(diags[0].message).toContain("Write 'background-color'");
        expect(underlined(html, diags[0])).toBe('backgroundColor: this.name');
    });

    it('flags an entry without a property separator', () => {
        expect(withMessage(diagnose('<div nb-style="color: this.name; this.name"></div>'), "is not a 'style-property: value' entry"))
            .toHaveLength(1);
    });

    it("hints at ';' when ',' separates style entries", () => {
        const diags = withMessage(diagnose('<div nb-style="color: this.name, width: this.name"></div>'), 'does not compile');
        expect(diags).toHaveLength(1);
        expect(diags[0].message).toContain("entries are separated by ';', not ','");
    });

    it('honors per-entry # and @ prefixes', () => {
        expect(diagnose('<div nb-style="color: #this.name; width: @10px"></div>')).toEqual([]);
    });
});

describe('computeTemplateDiagnostics — entity references', () => {
    it('accepts registered containers, aspects and templates (case-insensitive)', () => {
        const html = '<div nb-container="@details"></div><div nb-aspect:tooltip></div><div nb-template="@Card"></div>';
        expect(diagnose(html)).toEqual([]);
    });

    it('reports unknown names as Information (a library may register them)', () => {
        const html = '<div nb-container="@Missing"></div><div nb-aspect:ghost="1"></div><div nb-template="@nope"></div>';
        const diags = diagnose(html);
        expect(diags.map(d => d.severity)).toEqual([
            TemplateDiagnosticSeverity.Information,
            TemplateDiagnosticSeverity.Information,
            TemplateDiagnosticSeverity.Information,
        ]);
        expect(diags[0].message).toContain("No @Container named 'Missing'");
        expect(diags[1].message).toContain("No @Aspect named 'ghost'");
        expect(diags[2].message).toContain("No $Template named 'nope'");
    });

    it('skips computed container names and route slots', () => {
        expect(diagnose('<div nb-container="this.name"></div><div nb-container="%main"></div>')).toEqual([]);
    });

    it('runs only for templates associated with an analyzed class', () => {
        const analyzer = new DecoratorAnalyzer();
        const html = '<div nb-container="@Missing"></div>';
        expect(computeTemplateDiagnostics(parseTemplate(html), '/nowhere/x.html', analyzer)).toEqual([]);
    });
});

describe('computeTemplateDiagnostics — computed $Template registrations', () => {
    const COMPUTED_SOURCE = ENTITIES_SOURCE + `
        const ICONS = { 'icon-copy': '<svg></svg>' };
        export const icons = Object.entries(ICONS).map(([name, html]) => $Template(name, html));
    `;

    it('skips the unknown-template check (the names are only known at runtime)', () => {
        expect(diagnose('<span nb-template="@icon-copy"></span>', COMPUTED_SOURCE)).toEqual([]);
    });

    it('still checks containers and aspects', () => {
        const diags = diagnose('<div nb-container="@Missing"></div><div nb-aspect:ghost></div>', COMPUTED_SOURCE);
        expect(diags.map(d => d.message.substring(0, 12))).toEqual(['No @Containe', 'No @Aspect n']);
    });
});

describe('computeTemplateDiagnostics — severity classification', () => {
    // Error: the template text itself is broken. Warning: the analyzed
    // TypeScript disagrees, but something created at runtime could satisfy it.
    const severityOf = (html: string, fragment: string): TemplateDiagnosticSeverity => {
        const found = withMessage(diagnose(html), fragment);
        expect(found).toHaveLength(1);
        return found[0].severity;
    };

    it('reports broken expressions and malformed bindings as Error', () => {
        expect(severityOf('<div nb-value="this.name +"></div>', 'does not compile')).toBe(TemplateDiagnosticSeverity.Error);
        expect(severityOf('<div nb-value="this.save(); this.name"></div>', 'multiple statements')).toBe(TemplateDiagnosticSeverity.Error);
        expect(severityOf('<div nb-style="fontSize: this.name"></div>', 'kebab-case')).toBe(TemplateDiagnosticSeverity.Error);
        expect(severityOf('<div nb-container="@Details" nb-in:data="1" nb-in-ref:data="2"></div>', 'also bound')).toBe(TemplateDiagnosticSeverity.Error);
    });

    it('reports an unknown nb-* name as Warning (the runtime keeps custom nb-* attributes)', () => {
        expect(severityOf('<div nb-valeu="this.name"></div>', 'Unknown')).toBe(TemplateDiagnosticSeverity.Warning);
    });

    it('reports a member missing on the class as Warning (it may be assigned at runtime)', () => {
        expect(severityOf('<div nb-value="this.dynamic.value"></div>', 'does not exist')).toBe(TemplateDiagnosticSeverity.Warning);
    });

    it('reports an input on a possibly-registered-elsewhere element as Warning', () => {
        expect(severityOf('<div nb-in:data="this.name"></div>', 'never consumed')).toBe(TemplateDiagnosticSeverity.Warning);
    });

    it('keeps unknown entity names and repeat-scope hints at Information', () => {
        expect(severityOf('<div nb-container="@Missing"></div>', 'No @Container')).toBe(TemplateDiagnosticSeverity.Information);
        expect(severityOf('<div nb-value="item"></div>', 'repeat parameter')).toBe(TemplateDiagnosticSeverity.Information);
    });
});

describe('computeTemplateDiagnostics — review fixes (framework parity)', () => {
    it("reports '@' on nb-bound as a never-evaluated constant (Warning), not a compile failure", () => {
        // Bound.ts keeps a leading '@', so the value is the literal string "ping".
        const diags = diagnose('<div nb-bound="@ping"></div>');
        expect(diags).toHaveLength(1);
        expect(diags[0].message).toContain('constant literal');
        expect(diags[0].severity).toBe(TemplateDiagnosticSeverity.Warning);
    });

    it("quotes the runtime's log for nb-default with a value", () => {
        const diags = withMessage(diagnose('<div nb-switch="this.name"><p nb-default="x"></p></div>'), "must have no value");
        expect(diags).toHaveLength(1);
        expect(diags[0].message).toContain("can't have a value.");
    });

    it('flags every nb-default after the first under one switch (first wins)', () => {
        const html = '<div nb-switch="this.name"><p nb-default></p><p nb-case="@a"></p><p nb-default></p><p nb-default></p></div>';
        const diags = withMessage(diagnose(html), 'already has an');
        expect(diags.map(d => d.start)).toEqual([html.lastIndexOf('nb-default', html.lastIndexOf('nb-default') - 1), html.lastIndexOf('nb-default')]);
        expect(diags.every(d => d.severity === TemplateDiagnosticSeverity.Error)).toBe(true);
    });

    it('counts defaults per controlling switch (nested switches are separate)', () => {
        const html = '<div nb-switch="this.name"><p nb-default></p><div nb-case="@a" nb-switch="this.flag"><p nb-default></p></div></div>';
        expect(withMessage(diagnose(html), 'already has an')).toEqual([]);
    });

    it('does not count an nb-default the runtime already rejected (it has a value)', () => {
        const html = '<div nb-switch="this.name"><p nb-default="x"></p><p nb-default></p></div>';
        expect(withMessage(diagnose(html), 'already has an')).toEqual([]);
    });

    it('reports a prefixed nb-class bracket form once (shape), not again as a compile error', () => {
        const diags = diagnose('<div nb-class="#[this.name; this.name]"></div><div nb-class="#{a: this.flag; b: this.flag}"></div>');
        expect(withMessage(diags, 'disables nb-class')).toHaveLength(2);
        expect(withMessage(diags, 'does not compile')).toEqual([]);
        expect(withMessage(diags, 'multiple statements')).toEqual([]);
    });

    it('resolves nb-template names like the runtime (value trimmed, then everything after @)', () => {
        expect(diagnose('<span nb-template=" @card  "></span>')).toEqual([]);
        expect(withMessage(diagnose('<span nb-template="@ card"></span>'), "No $Template named ' card'")).toHaveLength(1);
    });
});

describe('computeTemplateDiagnostics — {{ }} interpolation quoting', () => {
    // The posthtml plugin writes {{ expr }} into nb-value with every '"'
    // turned into "'", so that is what the runtime compiles.
    it('compiles the plugin-rewritten text and explains the rewrite', () => {
        const diags = withMessage(diagnose('<p>{{ \'say "hi"\' }}</p>'), 'does not compile');
        expect(diags).toHaveLength(1);
        expect(diags[0].message).toContain('turns every \'"\'');
    });

    it('keeps plain "…" strings valid (they become \'…\')', () => {
        expect(diagnose('<p>{{ this.name === "a" ? "yes" : "no" }}</p>')).toEqual([]);
    });

    it('leaves attribute bindings alone (the plugin only rewrites {{ }})', () => {
        expect(diagnose('<p nb-value="\'say &quot;hi&quot;\'"></p>')).toEqual([]);
    });
});

describe('computeTemplateDiagnostics — second review (framework parity)', () => {
    const TRANSFORMER_SOURCE = ENTITIES_SOURCE + `
        @Transformer()
        class RowItem { transform(v: unknown) { return v; } }
    `;

    it('validates nb-var names like Helpers.isValidIdentifier (Unicode yes, reserved words no)', () => {
        expect(withMessage(diagnose('<div nb-var:café="1" nb-value="café"></div>'), 'not a valid JavaScript identifier')).toEqual([]);
        const reserved = withMessage(diagnose('<div nb-var:default="1"></div>'), 'not a valid JavaScript identifier');
        expect(reserved).toHaveLength(1);
        expect(reserved[0].message).toContain("value with 'default' name cannot be created");
    });

    it('validates repeat prefixes like the Repeat handler (reserved words rejected)', () => {
        const diags = withMessage(diagnose('<li nb-repeat:let="this.items"></li>'), 'not a valid JavaScript identifier');
        expect(diags).toHaveLength(1);
        expect(diags[0].message).toContain("repeat prefix 'let' name cannot be created");
    });

    it('flags a repeat prefix whose generated name is a transformer (case-sensitive, like names.indexOf)', () => {
        const diags = withMessage(diagnose('<li nb-repeat:row="this.items"></li>', TRANSFORMER_SOURCE), 'registered @Transformer');
        expect(diags).toHaveLength(1);
        expect(diags[0].message).toContain("'rowItem'");
        expect(diags[0].severity).toBe(TemplateDiagnosticSeverity.Error);
        expect(withMessage(diagnose('<li nb-repeat:col="this.items"></li>', TRANSFORMER_SOURCE), 'registered @Transformer')).toEqual([]);
    });

    it('flags every nb-repeat after the first on one element (L-20)', () => {
        const html = '<li nb-repeat="this.items" nb-repeat:outer="this.items"></li>';
        const diags = withMessage(diagnose(html), 'already has');
        expect(diags).toHaveLength(1);
        expect(html.substring(diags[0].start, diags[0].end)).toBe('nb-repeat:outer');
    });

    it('rejects an authored nb-encapsulated marker and nb-attr:nb-encapsulated', () => {
        expect(withMessage(diagnose('<div nb-encapsulated></div>'), 'framework-internal marker')).toHaveLength(1);
        expect(withMessage(diagnose('<div nb-attr:nb-encapsulated="1"></div>'), 'framework-reserved')).toHaveLength(1);
    });

    it("describes a bare, empty prefix handler as silent (the runtime keeps it as a plain attribute)", () => {
        const diags = withMessage(diagnose('<div nb-event=""></div>'), 'neither');
        expect(diags).toHaveLength(1);
        expect(diags[0].message).toContain('nothing is logged');
    });

    it("shows the '\\;' escape correctly in entry hints", () => {
        const diags = withMessage(diagnose('<div nb-style="color"></div>'), "is not a 'style-property: value' entry");
        expect(diags[0].message).toContain("as '\\;'");
    });
});

describe('computeTemplateDiagnostics — members the template creates', () => {
    const missing = (html: string) => withMessage(diagnose(html), 'does not exist').map(d => d.message);

    it('accepts members a binding of the same template assigns (drag-and-drop state)', () => {
        const html = '<div nb-repeat="this.items"' +
            ' nb-event:dragstart="this._dragStartIndex = index" nb-event:dragend="delete this._dragStartIndex"' +
            ' nb-event:dragenter="this.save(this._dragStartIndex, index), this._dragStartIndex = index"' +
            ' nb-event:drop="delete this._dragStartIndex, this._draggable = false"' +
            ' nb-attr:draggable="!!this._draggable"></div>' +
            '<button nb-event:pointerdown="this._draggable = true" nb-event:pointerup="this._draggable = false"></button>';
        expect(missing(html)).toEqual([]);
    });

    it('counts compound assignments and ++ / -- updates', () => {
        expect(missing('<p nb-exec="this.total += 1" nb-value="this.total"></p>')).toEqual([]);
        expect(missing('<p nb-exec="this.hits ??= 0" nb-value="this.hits"></p>')).toEqual([]);
        expect(missing('<p nb-event:click="this.clicks++" nb-value="this.clicks"></p>')).toEqual([]);
        expect(missing('<p nb-event:click="--this.left" nb-value="this.left"></p>')).toEqual([]);
    });

    it('does not count comparisons, arrows, nested writes, delete, or text in strings', () => {
        expect(missing('<p nb-if="this.a == 1"></p>')).toEqual(["Property 'a' does not exist on 'TestContainer'."]);
        expect(missing('<p nb-if="this.a === 1 || this.b >= 2 || this.c <= 3 || this.d != 4"></p>')).toHaveLength(4);
        expect(missing('<p nb-exec="this.a.b = 1"></p>')).toEqual(["Property 'a' does not exist on 'TestContainer'."]);
        expect(missing('<p nb-exec="delete this.a"></p>')).toEqual(["Property 'a' does not exist on 'TestContainer'."]);
        expect(missing('<p nb-exec="this.save(\'this.a = 1\')" nb-value="this.a"></p>')).toEqual(["Property 'a' does not exist on 'TestContainer'."]);
    });

    it('never counts @ constants (they are not evaluated)', () => {
        expect(missing('<p nb-value="@this.a = 1"></p><p nb-value="this.a"></p>')).toEqual(["Property 'a' does not exist on 'TestContainer'."]);
    });

    it('scopes created members to their own template', () => {
        // a different template (its own diagnose call) assigning 'a' does not help this one
        expect(missing('<p nb-value="this.a"></p>')).toEqual(["Property 'a' does not exist on 'TestContainer'."]);
    });
});
