import { KeyStore, paths } from '@zenera/cli/lib';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GYM_KIND } from '../src/cache.ts';
import {
    chooseEmbedding,
    chooseModel,
    MAX_CONFIGURED_PAGES,
    open,
    readSettings,
    resolveOperationPageLimits,
    writeSettings,
} from '../src/setup.ts';
import { loadSpec } from '../src/spec.ts';

describe('Gym setup', () => {
    let root: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'gym-setup-'));
        vi.stubEnv('ZENERA_HOME', root);
        vi.stubEnv('ZENERA_GYM_MODEL', undefined);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
    });

    it('uses Gym workspace and cache names', () => {
        expect(paths.gym()).toBe(join(root, 'gym'));
        expect(GYM_KIND).toBe('gym-handler');
    });

    it('reads and writes Gym settings, including a cleared model', async () => {
        expect(await readSettings()).toEqual({ version: 1 });
        writeSettings({ version: 1, model: 'openai:stored' });
        expect(await readSettings()).toEqual({ version: 1, model: 'openai:stored' });
        expect(existsSync(join(root, 'gym.json'))).toBe(true);
        writeSettings({ version: 1 });
        expect(await readSettings()).toEqual({ version: 1 });
    });

    it('reports malformed settings', async () => {
        writeFileSync(join(root, 'gym.json'), '{');
        await expect(readSettings()).rejects.toThrow('is not valid JSON');
    });

    it('keeps flag, environment, settings and default precedence', async () => {
        const keys = await KeyStore.open();
        keys.add('openai', 'default', 'sk-test');
        writeSettings({ version: 1, model: 'openai:stored' });
        vi.stubEnv('ZENERA_GYM_MODEL', 'openai:env');
        expect(await chooseModel(undefined, keys)).toEqual({ ref: 'openai:env', from: 'env' });
        expect(await chooseModel('openai:flag', keys)).toEqual({
            ref: 'openai:flag',
            from: 'flag',
        });
        vi.stubEnv('ZENERA_GYM_MODEL', '');
        expect(await chooseModel(undefined, keys)).toEqual({ ref: 'openai:stored', from: 'store' });
        writeSettings({ version: 1 });
        expect(await chooseModel(undefined, keys)).toMatchObject({ from: 'default' });
    });

    it('embeds the docs only when --embedding asks', async () => {
        const keys = await KeyStore.open();
        vi.stubEnv('OPENAI_API_KEY', undefined);
        vi.stubEnv('ZENERA_GYM_EMBEDDING', undefined);
        await expect(chooseEmbedding('on', keys)).rejects.toThrow('no embedding model');

        keys.add('openai', 'default', 'sk-test');
        vi.stubEnv('OPENAI_API_KEY', 'sk-test');
        writeSettings({ version: 1, embedding: 'openai:stored' });
        vi.stubEnv('ZENERA_GYM_EMBEDDING', 'openai:env');
        // Configured everywhere, yet off without the flag.
        for (const off of [undefined, '', 'off', 'none']) {
            expect(await chooseEmbedding(off, keys)).toEqual({ from: 'none' });
        }
        expect(await chooseEmbedding('openai:flag', keys)).toEqual({
            ref: 'openai:flag',
            from: 'flag',
        });

        // `on` takes the variable, then the setting, then the keys' default.
        expect(await chooseEmbedding('on', keys)).toEqual({ ref: 'openai:env', from: 'env' });
        vi.stubEnv('ZENERA_GYM_EMBEDDING', '');
        expect(await chooseEmbedding('default', keys)).toEqual({
            ref: 'openai:stored',
            from: 'store',
        });
        writeSettings({ version: 1 });
        expect(await chooseEmbedding('on', keys)).toMatchObject({
            ref: expect.stringMatching(/^openai:/),
            from: 'default',
        });
        vi.stubEnv('ZENERA_GYM_EMBEDDING', 'none');
        expect(await chooseEmbedding('on', keys)).toEqual({ from: 'env' });
    });

    it('accepts configured pagination boundaries 1 and 10000 and rejects 10001 and invalid values', async () => {
        const here = dirname(fileURLToPath(import.meta.url));
        const pagedSpec = join(here, 'specs', 'paged.yaml');
        const operations = await loadSpec(pagedSpec);
        const listMachines = operations.find((o) => o.operationId === 'listMachines')!;

        expect(MAX_CONFIGURED_PAGES).toBe(10000);
        expect(resolveOperationPageLimits(['listMachines=1'], operations)).toEqual({
            [listMachines.key]: 1,
        });
        expect(resolveOperationPageLimits(['listMachines=10000'], operations)).toEqual({
            [listMachines.key]: 10000,
        });

        for (const invalid of [
            'listMachines=10001',
            `listMachines=${Number.MAX_SAFE_INTEGER}`,
            `listMachines=${Number.MAX_SAFE_INTEGER + 1}`,
            'listMachines=99999999999999999999',
            'listMachines=0',
            'listMachines=-1',
            'listMachines=1.5',
            'listMachines=01',
            'listMachines=NaN',
            'listMachines=Infinity',
            'listMachines=',
            '=10',
            'listMachines',
        ]) {
            expect(() => resolveOperationPageLimits([invalid], operations)).toThrow();
        }

        expect(() => resolveOperationPageLimits(['unknownOp=10'], operations)).toThrow();
        expect(() => resolveOperationPageLimits(['listTags=10'], operations)).toThrow();
        expect(() =>
            resolveOperationPageLimits(['listMachines=1', 'listMachines=2'], operations),
        ).toThrow();

        // open() rejects values above the limit and invalid counts before initializing handlers.
        await expect(
            open({
                schemas: [pagedSpec],
                pages: ['listMachines=10001'],
                cwd: here,
                cache: join(root, 'cache'),
            }),
        ).rejects.toThrow(/10000/);

        await expect(
            open({
                schemas: [pagedSpec],
                pages: [`listMachines=${Number.MAX_SAFE_INTEGER}`],
                cwd: here,
                cache: join(root, 'cache'),
            }),
        ).rejects.toThrow(/10000/);

        await expect(
            open({
                schemas: [pagedSpec],
                pages: ['listMachines=0'],
                cwd: here,
                cache: join(root, 'cache'),
            }),
        ).rejects.toThrow(/Invalid --pages/);
    });
});
