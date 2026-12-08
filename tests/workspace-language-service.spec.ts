import { WorkspaceLanguageService } from '../src/workspace-language-service';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

describe('WorkspaceLanguageService', () => {
    let tmpRoot: string;
    const cleanup: string[] = [];

    function writeFile(relPath: string, content: string): string {
        const fullPath = path.join(tmpRoot, relPath);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content, 'utf-8');
        return fullPath;
    }

    beforeEach(() => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nbond-ws-ls-test-'));
        cleanup.push(tmpRoot);
    });

    afterEach(() => {
        while (cleanup.length > 0) {
            const dir = cleanup.pop();
            try { fs.rmSync(dir!, { recursive: true, force: true }); } catch { /* ignore */ }
        }
    });

    it('initialize creates one LanguageService per tsconfig group', () => {
        writeFile('proj-a/tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2020' } }));
        writeFile('proj-b/tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022' } }));
        const a = writeFile('proj-a/src/a.ts', 'export const a = 1;');
        const b = writeFile('proj-b/src/b.ts', 'export const b = 1;');

        const ws = new WorkspaceLanguageService();
        ws.initialize([a, b]);

        const services = ws.getAllLanguageServices();
        expect(services.length).toBe(2);

        // Each file is routable to its own LanguageService
        expect(ws.getLanguageServiceForFile(a)).toBeDefined();
        expect(ws.getLanguageServiceForFile(b)).toBeDefined();
        expect(ws.getLanguageServiceForFile(a)).not.toBe(ws.getLanguageServiceForFile(b));

        ws.dispose();
    });

    it('setFile bumps version and returns the right LanguageService', () => {
        writeFile('tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2020' } }));
        const file = writeFile('src/a.ts', 'export const a = 1;');

        const ws = new WorkspaceLanguageService();
        ws.initialize([file]);

        const lsBefore = ws.getLanguageServiceForFile(file);
        expect(lsBefore).toBeDefined();

        // Inject new content for the same file
        ws.setFile(file, 'export const a = 2; export const b = 3;');
        const lsAfter = ws.getLanguageServiceForFile(file);
        // Same LS instance — content updates don't churn services
        expect(lsAfter).toBe(lsBefore);

        // The Program should reflect the in-memory content
        const program = lsAfter!.getProgram();
        const sf = program!.getSourceFile(file);
        expect(sf?.getText()).toContain('export const b = 3;');

        ws.dispose();
    });

    it('setFile creates a group on the fly for unknown files', () => {
        writeFile('tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022' } }));
        const newFile = writeFile('src/new.ts', 'export const x = 1;');

        const ws = new WorkspaceLanguageService();
        // Initialize with no files
        ws.initialize([]);
        expect(ws.getAllLanguageServices().length).toBe(0);

        // Add a file post-init — should spin up the right group
        ws.setFile(newFile, 'export const x = 1;');
        expect(ws.getAllLanguageServices().length).toBe(1);
        expect(ws.getLanguageServiceForFile(newFile)).toBeDefined();

        ws.dispose();
    });

    // ---- Regression: removeFile deleted the version counter, so a deleted
    // and recreated file restarted at version 1 — the shared DocumentRegistry
    // could serve a stale AST for the repeated (fileName, version) pair. ----
    it('keeps script versions monotonic across remove and re-add', () => {
        writeFile('tsconfig.json', JSON.stringify({ compilerOptions: {} }));
        const file = writeFile('src/a.ts', 'export const a = 1;');

        const ws = new WorkspaceLanguageService();
        ws.initialize([file]);
        ws.setFile(file, 'export const a = 2;');   // version 1
        ws.removeFile(file);                        // must bump, not delete
        ws.setFile(file, 'export const a = 3;');   // strictly greater again

        const groups = (ws as any).groups as Map<string, any>;
        const group = groups.values().next().value;
        const versions = (group as any).fileVersions as Map<string, number>;
        const key = file.replace(/\\/g, '/');
        expect(versions.get(key)).toBeGreaterThanOrEqual(3);

        // And the program reflects the latest content
        const program = ws.getLanguageServiceForFile(file)!.getProgram();
        expect(program!.getSourceFile(file)?.getText()).toContain('a = 3');

        ws.dispose();
    });

    it('removeFile drops the file from its group', () => {
        writeFile('tsconfig.json', JSON.stringify({ compilerOptions: {} }));
        const fileA = writeFile('src/a.ts', 'export const a = 1;');
        const fileB = writeFile('src/b.ts', 'export const b = 1;');

        const ws = new WorkspaceLanguageService();
        ws.initialize([fileA, fileB]);

        ws.removeFile(fileA);
        expect(ws.getLanguageServiceForFile(fileA)).toBeUndefined();
        // The other file is unaffected
        expect(ws.getLanguageServiceForFile(fileB)).toBeDefined();

        ws.dispose();
    });

    // ---- Failure-isolation regressions ----
    // Our extension MUST NOT propagate failures up into VS Code's
    // event loop / file watchers / commands — otherwise a buggy state can
    // disable VS Code's native TS/HTML/CSS support until the user disables
    // our extension manually. These tests pin down the safe boundaries.

    // ---- Logger wiring (catastrophic failures must be observable) ----
    it('logs context when initialize fails on a corrupted group', () => {
        const { setLogger, resetLogger } = require('../src/logger');
        writeFile('proj-a/tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2020' } }));
        const a = writeFile('proj-a/src/a.ts', 'export const a = 1;');

        const captured: string[] = [];
        setLogger((m: string) => captured.push(m));
        try {
            // Force ts.createLanguageService to throw via a sabotaged ts.sys
            // would be too invasive — instead, we rely on `dispose()` test
            // (next) to prove the wiring; this test verifies that when a
            // non-fatal warning happens (corrupt group), logging is invoked.
            const ws = new WorkspaceLanguageService();

            // Simulate a thrown dispose() to trigger the logged path
            ws.initialize([a]);
            const groups = (ws as any).groups as Map<string, any>;
            for (const g of groups.values()) {
                g.dispose = () => { throw new Error('dispose-time corruption'); };
            }
            ws.dispose();

            expect(captured.some(m => m.includes('dispose.group') && m.includes('dispose-time corruption'))).toBe(true);
        } finally {
            resetLogger();
        }
    });

    it('logs context when removeFile throws internally', () => {
        const { setLogger, resetLogger } = require('../src/logger');
        writeFile('tsconfig.json', JSON.stringify({ compilerOptions: {} }));
        const f = writeFile('src/a.ts', 'export const a = 1;');

        const ws = new WorkspaceLanguageService();
        ws.initialize([f]);

        // Sabotage the group's removeFile to throw
        const groups = (ws as any).groups as Map<string, any>;
        for (const g of groups.values()) {
            g.removeFile = () => { throw new Error('removeFile broke'); };
        }

        const captured: string[] = [];
        setLogger((m: string) => captured.push(m));
        try {
            ws.removeFile(f);
            expect(captured.some(m => m.includes('removeFile') && m.includes('removeFile broke'))).toBe(true);
        } finally {
            resetLogger();
            ws.dispose();
        }
    });

    it('initialize does not throw when one tsconfig is malformed', () => {
        // Project A is fine; project B has a tsconfig that fails to parse.
        // The bad project must not block the good one from initializing.
        writeFile('proj-a/tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2020' } }));
        writeFile('proj-b/tsconfig.json', '{ this is : invalid /// json }');
        const a = writeFile('proj-a/src/a.ts', 'export const a = 1;');
        const b = writeFile('proj-b/src/b.ts', 'export const b = 1;');

        const ws = new WorkspaceLanguageService();
        expect(() => ws.initialize([a, b])).not.toThrow();

        // Project A still has a working LS even though B's tsconfig is broken.
        expect(ws.getLanguageServiceForFile(a)).toBeDefined();
        ws.dispose();
    });

    it('setFile is exception-safe even for nonsense paths', () => {
        const ws = new WorkspaceLanguageService();
        // No file actually exists here — derive paths walk to nothing
        expect(() => ws.setFile('', 'content')).not.toThrow();
        expect(() => ws.setFile(' bad', 'content')).not.toThrow();
        ws.dispose();
    });

    it('removeFile never throws (called from watcher delete events)', () => {
        const ws = new WorkspaceLanguageService();
        // File never tracked → removeFile must still be safe
        expect(() => ws.removeFile('/never/seen.ts')).not.toThrow();
        ws.dispose();
    });

    it('dispose continues even if a group throws', () => {
        const ws = new WorkspaceLanguageService();
        writeFile('tsconfig.json', JSON.stringify({ compilerOptions: {} }));
        const f = writeFile('src/a.ts', 'export const a = 1;');
        ws.initialize([f]);

        // Corrupt one of the groups so dispose() throws on it.
        const services = (ws as any).groups as Map<string, any>;
        for (const g of services.values()) {
            g.dispose = () => { throw new Error('disposed already'); };
        }
        expect(() => ws.dispose()).not.toThrow();
    });

    it('dispose clears all groups', () => {
        writeFile('tsconfig.json', JSON.stringify({ compilerOptions: {} }));
        const file = writeFile('src/a.ts', 'export const a = 1;');

        const ws = new WorkspaceLanguageService();
        ws.initialize([file]);
        expect(ws.getAllLanguageServices().length).toBe(1);

        ws.dispose();
        expect(ws.getAllLanguageServices().length).toBe(0);
    });
});
