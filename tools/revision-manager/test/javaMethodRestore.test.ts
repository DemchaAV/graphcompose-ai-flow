import { describe, expect, it } from 'vitest';
import {
  JavaMethodRestoreError,
  parseTopLevelJavaMethods,
  regionNameToRenderMethod,
  restoreJavaMethod,
} from '../src/javaMethodRestore.js';

describe('regionNameToRenderMethod', () => {
  it('converts region names to render<PascalCase> identifiers', () => {
    expect(regionNameToRenderMethod('header')).toBe('renderHeader');
    expect(regionNameToRenderMethod('Header')).toBe('renderHeader');
    expect(regionNameToRenderMethod('work-experience')).toBe('renderWorkExperience');
    expect(regionNameToRenderMethod('work_experience')).toBe('renderWorkExperience');
    expect(regionNameToRenderMethod('WorkExperience')).toBe('renderWorkExperience');
    expect(regionNameToRenderMethod('line items')).toBe('renderLineItems');
  });

  it('returns null for names already starting with render or invalid identifiers', () => {
    expect(regionNameToRenderMethod('renderHeader')).toBeNull();
    expect(regionNameToRenderMethod('render')).toBeNull();
    expect(regionNameToRenderMethod('')).toBeNull();
    expect(regionNameToRenderMethod('   ')).toBeNull();
    expect(regionNameToRenderMethod('Header.ContactStrip')).toBeNull();
  });
});

describe('parseTopLevelJavaMethods', () => {
  it('extracts only top-level class-body methods and ignores fields, initializers, constructors, and nested types', () => {
    const java = [
      'package com.example;',
      '',
      'import java.util.*;',
      '',
      'public final class SampleTemplate {',
      '    private static final double WIDTH = 595.0;',
      '    private static final int[] WEIGHTS = { 1, 2, 3 };',
      '    private static final Runnable INIT = () -> {',
      '        System.out.println("init");',
      '    };',
      '    private static final Comparator<String> CMP = new Comparator<>() {',
      '        public int compare(String a, String b) { return 0; }',
      '        private void renderHeader() { }',
      '    };',
      '',
      '    private record IconSpec(String fileName, double size) {',
      '        String label() { return fileName; }',
      '    }',
      '',
      '    private static class Helper {',
      '        private void renderHeader() { }',
      '    }',
      '',
      '    static {',
      '        System.out.println("static init");',
      '    }',
      '',
      '    {',
      '        System.out.println("instance init");',
      '    }',
      '',
      '    public SampleTemplate() {',
      '    }',
      '',
      '    public void compose(String doc) {',
      '        if (doc != null) {',
      '            for (int i = 0; i < 1; i++) {',
      '                while (false) {',
      '                    switch (i) {',
      '                        default -> { }',
      '                    }',
      '                }',
      '            }',
      '        }',
      '        try {',
      '            synchronized (this) {',
      '                do {',
      '                    Runnable r = new Runnable() {',
      '                        public void run() { }',
      '                        private void renderHeader() { }',
      '                    };',
      '                } while (false);',
      '            }',
      '        } catch (RuntimeException e) {',
      '            return;',
      '        }',
      '    }',
      '',
      '    private void renderHeader() {',
      '        // top-level header',
      '    }',
      '}',
      '',
    ].join('\n');

    const methods = parseTopLevelJavaMethods(java);
    expect(methods.map((m) => m.name)).toEqual(['compose', 'renderHeader']);
  });

  it('parses methods inside top-level record and enum declarations', () => {
    const recordJava = [
      'public record CardTemplate(String title) {',
      '    public CardTemplate {',
      '        if (title == null) throw new IllegalArgumentException();',
      '    }',
      '',
      '    private void renderHeader() {',
      '        System.out.println(title);',
      '    }',
      '}',
      '',
    ].join('\n');

    expect(parseTopLevelJavaMethods(recordJava).map((m) => m.name)).toEqual(['renderHeader']);

    const enumJava = [
      'public enum ThemeTemplate {',
      '    LIGHT("l") {',
      '        @Override public String label() { return "L"; }',
      '    },',
      '    DARK("d");',
      '',
      '    private final String code;',
      '    ThemeTemplate(String code) { this.code = code; }',
      '',
      '    public String label() { return code; }',
      '    private void renderHeader() { }',
      '}',
      '',
    ].join('\n');

    expect(parseTopLevelJavaMethods(enumJava).map((m) => m.name)).toEqual([
      'label',
      'renderHeader',
    ]);
  });

  it('handles braces inside strings, escapes, char literals, text blocks, and comments', () => {
    const java = [
      'public class TrickyLiterals {',
      '    private void renderHeader() {',
      '        String a = "} } \\" } \\\\";',
      "        char b = '}';",
      "        char c = '\\'';",
      '        String block = """',
      '                } } {',
      '                \\""" still inside text block }',
      '                \\\\"""',
      '                ; // after escaped backslash closing quotes',
      '        String block2 = """',
      '                } another }',
      '                """;',
      '        // line comment with } } }',
      '        /* block comment with } } { */',
      '    }',
      '',
      '    private void renderFooter() {',
      '        System.out.println("footer");',
      '    }',
      '}',
      '',
    ].join('\n');

    const methods = parseTopLevelJavaMethods(java);
    expect(methods.map((m) => m.name)).toEqual(['renderHeader', 'renderFooter']);
    expect(methods[0]!.text).toContain('/* block comment with } } { */');
    expect(methods[0]!.text).not.toContain('renderFooter');
  });

  it('handles multi-line signatures, generics, throws clauses, annotations, and Javadoc', () => {
    const java = [
      'public class GenericTemplate {',
      '    // Section banner not attached as Javadoc',
      '    /** Renders the work experience section. */',
      '    @SuppressWarnings({"unchecked", "rawtypes"})',
      '    @Deprecated(since = "1.0")',
      '    private synchronized <T extends Comparable<? super T>>',
      '    Map<String, List<? extends T>>',
      '    renderWorkExperience(',
      '            List<T> items,',
      '            String title',
      '    )',
      '            throws java.io.IOException,',
      '                   IllegalStateException {',
      '        return Map.of();',
      '    }',
      '}',
      '',
    ].join('\n');

    const methods = parseTopLevelJavaMethods(java);
    expect(methods.map((m) => m.name)).toEqual(['renderWorkExperience']);
    expect(methods[0]!.text).toContain('/** Renders the work experience section. */');
    expect(methods[0]!.text).toContain('@SuppressWarnings({"unchecked", "rawtypes"})');
    expect(methods[0]!.text).not.toContain('Section banner');
  });
});

describe('restoreJavaMethod', () => {
  const makeTemplate = (opts: {
    headerBody: string;
    headerDoc?: string;
    footerBody: string;
    constant?: string;
    eol?: '\n' | '\r\n';
  }) => {
    const eol = opts.eol ?? '\n';
    const lines = [
      'package com.example;',
      '',
      'public final class InvoiceTemplate {',
      `    private static final double MARGIN = ${opts.constant ?? '24.0'};`,
      '',
      ...(opts.headerDoc ? [`    ${opts.headerDoc}`] : []),
      '    @SuppressWarnings("unused")',
      '    private void renderHeader(String title) {',
      `        ${opts.headerBody}`,
      '    }',
      '',
      '    private void renderFooter(String note) {',
      `        ${opts.footerBody}`,
      '    }',
      '}',
      '',
    ];
    return lines.join(eol);
  };

  it('splices only the target method (with Javadoc and annotations) while keeping sibling edits and constants', () => {
    const source = makeTemplate({
      headerDoc: '/** Source header doc. */',
      headerBody: 'System.out.println("good header " + title);',
      footerBody: 'System.out.println("old footer");',
      constant: '16.0',
    });
    const draft = makeTemplate({
      headerDoc: '/** Broken draft header doc. */',
      headerBody: 'System.out.println("broken header");',
      footerBody: 'System.out.println("kept draft footer");',
      constant: '32.0',
    });

    const result = restoreJavaMethod(draft, source, 'renderHeader');
    expect(result.methodName).toBe('renderHeader');
    expect(result.content).toContain('/** Source header doc. */');
    expect(result.content).toContain('System.out.println("good header " + title);');
    expect(result.content).not.toContain('Broken draft header doc');
    expect(result.content).not.toContain('broken header');
    // Draft's sibling method and constants are preserved intact.
    expect(result.content).toContain('private static final double MARGIN = 32.0;');
    expect(result.content).toContain('System.out.println("kept draft footer");');
    expect(result.content).not.toContain('old footer');
  });

  it('resolves region names (header, work-experience, work_experience) to render<PascalCase>', () => {
    const base = (body: string) =>
      [
        'public class CvTemplate {',
        '    private void renderWorkExperience() {',
        `        ${body}`,
        '    }',
        '    private void renderSkills() {',
        '        System.out.println("draft skills");',
        '    }',
        '}',
        '',
      ].join('\n');

    const source = base('System.out.println("restored experience");');
    const draft = base('System.out.println("broken experience");');

    for (const alias of ['work-experience', 'work_experience', 'WorkExperience']) {
      const res = restoreJavaMethod(draft, source, alias);
      expect(res.methodName).toBe('renderWorkExperience');
      expect(res.content).toContain('restored experience');
      expect(res.content).toContain('draft skills');
    }
  });

  it('prefers exact method name match over region-name derivation', () => {
    const make = (headerBody: string, renderHeaderBody: string) =>
      [
        'public class Template {',
        `    private void header() { ${headerBody} }`,
        `    private void renderHeader() { ${renderHeaderBody} }`,
        '}',
        '',
      ].join('\n');

    const source = make('oldExact();', 'oldRender();');
    const draft = make('newExact();', 'newRender();');

    const res = restoreJavaMethod(draft, source, 'header');
    expect(res.methodName).toBe('header');
    expect(res.content).toContain('oldExact();');
    expect(res.content).toContain('newRender();');
  });

  it('preserves draft line endings (CRLF vs LF) regardless of source line endings', () => {
    const lfSource = makeTemplate({
      headerBody: 'a();\n        b();',
      footerBody: 'oldFooter();',
      eol: '\n',
    });
    const crlfDraft = makeTemplate({
      headerBody: 'broken();',
      footerBody: 'keepFooter();',
      eol: '\r\n',
    });

    const crlfOut = restoreJavaMethod(crlfDraft, lfSource, 'header');
    expect(crlfOut.content).toContain('\r\n');
    expect(crlfOut.content.replace(/\r\n/g, '')).not.toContain('\n');
    expect(crlfOut.content).toContain('a();\r\n        b();');

    const crlfSource = makeTemplate({
      headerBody: 'a();\r\n        b();',
      footerBody: 'oldFooter();',
      eol: '\r\n',
    });
    const lfDraft = makeTemplate({
      headerBody: 'broken();',
      footerBody: 'keepFooter();',
      eol: '\n',
    });

    const lfOut = restoreJavaMethod(lfDraft, crlfSource, 'header');
    expect(lfOut.content).not.toContain('\r\n');
    expect(lfOut.content).toContain('a();\n        b();');
  });

  it('writes the restored method with the line endings of the draft method it replaces in a mixed file', () => {
    // CRLF everywhere except renderHeader, which an LF-only tool rewrote.
    const draft =
      'public class T {\r\n' +
      '    void renderTitle() {\r\n        title();\r\n    }\r\n' +
      '    void renderHeader() {\n        bad();\n    }\n' +
      '    void renderFooter() {\r\n        footer();\r\n    }\r\n' +
      '}\r\n';
    const source = draft
      .replace('bad();', 'good();\r\n        more();')
      .replace(/(?<!\r)\n/g, '\r\n');

    const out = restoreJavaMethod(draft, source, 'renderHeader').content;
    expect(out).toBe(
      draft.replace('bad();', 'good();\n        more();'),
    );
    // Splicing a method onto itself leaves a mixed file byte-identical.
    for (const name of ['renderTitle', 'renderHeader', 'renderFooter']) {
      expect(restoreJavaMethod(draft, draft, name).content).toBe(draft);
    }
  });

  it('replaces a method cleanly even when source adds or removes Javadoc and annotations', () => {
    const sourceNoDoc = [
      'public class T {',
      '    private void renderHeader() {',
      '        good();',
      '    }',
      '}',
      '',
    ].join('\n');
    const draftWithDoc = [
      'public class T {',
      '    /** Old doc. */',
      '    @SuppressWarnings("unused")',
      '    private void renderHeader() {',
      '        bad();',
      '    }',
      '}',
      '',
    ].join('\n');

    const stripped = restoreJavaMethod(draftWithDoc, sourceNoDoc, 'renderHeader');
    expect(stripped.content).toBe(sourceNoDoc);

    const added = restoreJavaMethod(sourceNoDoc, draftWithDoc, 'renderHeader');
    expect(added.content).toBe(draftWithDoc);
  });

  it('keeps the draft layout when the method shares its line with other code in one revision', () => {
    const inline = 'public class T { void renderHeader() { bad(); } }\n';
    const block = [
      'public class T {',
      '    void renderHeader() {',
      '        good();',
      '    }',
      '}',
      '',
    ].join('\n');

    // Draft inline, source on its own lines: the source indent is dropped.
    expect(restoreJavaMethod(inline, block, 'renderHeader').content).toBe(
      'public class T { void renderHeader() {\n        good();\n    } }\n',
    );
    // Draft on its own line, source inline: the draft indent is kept.
    expect(restoreJavaMethod(block, inline, 'renderHeader').content).toBe(
      'public class T {\n    void renderHeader() { bad(); }\n}\n',
    );
  });

  it('parses generic top-level class headers and qualified annotations', () => {
    const java = [
      '@com.example.Marker(order = 1)',
      'public class Sorted<T extends Comparable<T>> implements java.util.function.Supplier<java.util.List<T>> {',
      '    @Override',
      '    public java.util.List<T> get() { return java.util.List.of(); }',
      '    @com.example.Marker private int[] renderHeader()[] { return new int[0][]; }',
      '}',
      '',
    ].join('\n');
    expect(parseTopLevelJavaMethods(java).map((m) => m.name)).toEqual(['get', 'renderHeader']);
  });

  it('refuses a draft method whose header swallowed a sibling field missing its semicolon', () => {
    const source = [
      'class T {',
      '    @Inject private Theme theme;',
      '    void renderHeader() { good(); }',
      '}',
      '',
    ].join('\n');
    for (const field of ['@Inject private Theme theme', 'private Map<String, Theme> themes', 'private int[] sizes']) {
      const draft = source.replace('@Inject private Theme theme;', field).replace('good();', 'bad();');
      expect(() => restoreJavaMethod(draft, source, 'renderHeader')).toThrow(/not found in draft template/);
    }
  });

  it('refuses to move a method between top-level types', () => {
    const draft = 'class A { int f; void renderHeader() { f = 1; } }\nclass H { }\n';
    const source = 'class A { int f; }\nclass H { void renderHeader() { fromH(); } }\n';
    expect(() => restoreJavaMethod(draft, source, 'renderHeader')).toThrow(
      /declared in type H in source template but in type A in draft template/,
    );
    const sameType = draft.replace('f = 1;', 'f = 2;');
    expect(restoreJavaMethod(sameType, draft, 'renderHeader').content).toBe(draft);
  });

  it('uses the file line ending for a restored method that replaces a one-line draft method', () => {
    const draft = 'class T {\r\n    void renderHeader() { bad(); }\r\n}\r\n';
    const source = 'class T {\n    void renderHeader() {\n        good();\n    }\n}\n';
    expect(restoreJavaMethod(draft, source, 'renderHeader').content).toBe(
      'class T {\r\n    void renderHeader() {\r\n        good();\r\n    }\r\n}\r\n',
    );
  });

  it('fails closed when target method is missing from source or draft', () => {
    const withHeader = 'public class T { void renderHeader() {} }\n';
    const withoutHeader = 'public class T { void renderFooter() {} }\n';

    expect(() => restoreJavaMethod(withHeader, withoutHeader, 'renderHeader')).toThrow(
      JavaMethodRestoreError,
    );
    expect(() => restoreJavaMethod(withHeader, withoutHeader, 'renderHeader')).toThrow(
      /not found in source template/,
    );

    expect(() => restoreJavaMethod(withoutHeader, withHeader, 'renderHeader')).toThrow(
      JavaMethodRestoreError,
    );
    expect(() => restoreJavaMethod(withoutHeader, withHeader, 'renderHeader')).toThrow(
      /not found in draft template/,
    );
  });

  it('fails closed when target method is overloaded (ambiguous) in source or draft', () => {
    const overloaded = [
      'public class T {',
      '    private void renderHeader() {}',
      '    private void renderHeader(String title) {}',
      '}',
      '',
    ].join('\n');
    const single = 'public class T { private void renderHeader() {} }\n';

    expect(() => restoreJavaMethod(single, overloaded, 'renderHeader')).toThrow(/ambiguous.*declared 2 times/);
    expect(() => restoreJavaMethod(overloaded, single, 'renderHeader')).toThrow(/ambiguous.*declared 2 times/);
  });

  it('fails closed on unbalanced braces, unbalanced parens, or unterminated comments/strings/chars/text blocks', () => {
    const valid = 'public class T { void renderHeader() {} }\n';

    const unclosedBrace = 'public class T { void renderHeader() { \n';
    const extraBrace = 'public class T { void renderHeader() {} } }\n';
    const unclosedParen = 'public class T { void renderHeader(String a {} }\n';
    const unterminatedComment = 'public class T { /* unclosed\n void renderHeader() {} }\n';
    const unterminatedString = 'public class T { void renderHeader() { String s = "oops; } }\n';
    const unterminatedChar = "public class T { void renderHeader() { char c = 'x; } }\n";
    const unterminatedTextBlock = 'public class T { void renderHeader() { String s = """\nhello; } }\n';

    for (const [bad, pattern] of [
      [unclosedBrace, /unbalanced braces/],
      [extraBrace, /unbalanced braces/],
      [unclosedParen, /unbalanced parentheses/],
      [unterminatedComment, /unterminated block comment/],
      [unterminatedString, /unterminated string literal/],
      [unterminatedChar, /unterminated char literal/],
      [unterminatedTextBlock, /unterminated text block/],
    ] as const) {
      expect(() => restoreJavaMethod(valid, bad, 'renderHeader')).toThrow(pattern);
      expect(() => restoreJavaMethod(bad, valid, 'renderHeader')).toThrow(pattern);
    }
  });
});
