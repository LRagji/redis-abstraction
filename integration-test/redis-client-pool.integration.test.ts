import * as tc from 'testcontainers';
import { Redis, Cluster } from 'ioredis';
import { createClient } from 'redis';
import { mkdtemp, writeFile, unlink, rm } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import * as LUT from '../dist/index.js';

type Backend = 'RedisClientPool' | 'IORedisClientPool' | 'IORedisClientPool (cluster)';
type Connection = Pick<ReturnType<typeof createClient>, 'isOpen' | 'isReady'> | Redis | Cluster;

const containers: tc.StartedTestContainer[] = [];
const redisImage = 'redis:7.4-alpine';
const clusterPassword = 'integration-password';
let nodeRedisURL: string;
let ioRedisURL: string;
let clusterURL: string;

function parseRedisConnectionString(connectionString: string) {
    return { password: decodeURIComponent(new URL(connectionString).password) || undefined };
}

function isClosed(client: Connection): boolean {
    return client instanceof Redis || client instanceof Cluster
        ? client.status === 'end'
        : !client.isOpen;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, message: string) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
        if (await predicate()) {
            return;
        }
        await delay(25);
    }
    assert.fail(message);
}

function createFixture(backend: Backend, idlePoolSize = 2) {
    const clients: Connection[] = [];
    const errors: Error[] = [];
    let pool: LUT.IRedisClientPool;
    if (backend === 'RedisClientPool') {
        const createConnection = () => {
            const client = createClient({ url: nodeRedisURL });
            client.on('error', error => { errors.push(error); });
            clients.push(client);
            return client;
        };
        pool = new LUT.RedisClientPool<LUT.TRedisCommonCommands>(createConnection as any, idlePoolSize);
    }
    else {
        const endpoints = backend === 'IORedisClientPool' ? [ioRedisURL] : [clusterURL, clusterURL];
        const createConnection = () => {
            const client = LUT.IORedisClientPool.IORedisClientClusterFactory(
                endpoints, Redis as any, Cluster as any, parseRedisConnectionString
            );
            assert.ok(client instanceof Redis || client instanceof Cluster);
            client.on('error', error => { errors.push(error); });
            clients.push(client);
            return client;
        };
        pool = new LUT.IORedisClientPool<LUT.TIORedisCommonCommands>(createConnection, idlePoolSize);
    }
    return { pool, clients, errors };
}

async function closeFixture(fixture: ReturnType<typeof createFixture>) {
    await fixture.pool.shutdown();
    await waitFor(() => fixture.clients.every(isClosed), 'Pool left live connections after shutdown');
    assert.deepEqual(fixture.errors, [], 'Unexpected Redis connection errors');
}

before(async () => {
    const standaloneURLs = await Promise.all([0, 1].map(async () => {
        const container = await new tc.GenericContainer(redisImage)
            .withTmpFs({ '/data': 'rw' })
            .withExposedPorts(6379)
            .start();
        containers.push(container);
        return `redis://${container.getHost()}:${container.getMappedPort(6379)}`;
    }));
    [nodeRedisURL, ioRedisURL] = standaloneURLs;

    const clusterContainer = await new tc.GenericContainer(redisImage)
        .withTmpFs({ '/data': 'rw' })
        .withExposedPorts(6379)
        .withCommand([
            'redis-server', '--cluster-enabled', 'yes', '--cluster-config-file', 'nodes.conf',
            '--requirepass', clusterPassword
        ])
        .withWaitStrategy(tc.Wait.forLogMessage(/Ready to accept connections/))
        .start();
    containers.push(clusterContainer);
    const host = clusterContainer.getHost();
    const port = clusterContainer.getMappedPort(6379);
    const { address } = await lookup(host);
    clusterURL = `redis://:${clusterPassword}@${host}:${port}`;
    const cli = ['redis-cli', '--no-auth-warning', '-a', clusterPassword];

    // Advertise the mapped port so the host-side Cluster client can discover the node.
    const announce = await clusterContainer.exec([
        ...cli, 'CONFIG', 'SET', 'cluster-announce-ip', address, 'cluster-announce-port', String(port)
    ]);
    assert.equal(announce.exitCode, 0, announce.output);
    assert.equal(announce.output.trim(), 'OK');
    const slots = await clusterContainer.exec([...cli, 'CLUSTER', 'ADDSLOTSRANGE', '0', '16383']);
    assert.equal(slots.exitCode, 0, slots.output);
    assert.equal(slots.output.trim(), 'OK');
    await waitFor(async () => {
        const info = await clusterContainer.exec([...cli, 'CLUSTER', 'INFO']);
        assert.equal(info.exitCode, 0, info.output);
        return info.output.includes('cluster_state:ok');
    }, 'Redis cluster did not become ready');
}, { timeout: 120_000 });

after(async () => {
    await Promise.all(containers.map(container => container.stop()));
});

for (const backend of ['RedisClientPool', 'IORedisClientPool', 'IORedisClientPool (cluster)'] as const) {
    describe(backend, { timeout: 30_000 }, () => {
        let fixture: ReturnType<typeof createFixture>;
        let pool: LUT.IRedisClientPool;

        beforeEach(async () => {
            fixture = createFixture(backend);
            pool = fixture.pool;
            await pool.initialize();
        });

        afterEach(async () => {
            if (fixture !== undefined) {
                await closeFixture(fixture);
            }
        });

        test('initialize makes every preallocated client usable', async () => {
            assert.equal(fixture.clients.length, 2);
            await Promise.all([pool.acquire('first'), pool.acquire('second')]);
            assert.deepEqual(
                await Promise.all([pool.run('first', ['PING']), pool.run('second', ['PING'])]),
                ['PONG', 'PONG']
            );
            assert.ok(fixture.clients.every(client =>
                client instanceof Redis || client instanceof Cluster ? client.status === 'ready' : client.isReady
            ));
        });

        test('unique tokens identify distinct clients and released clients are reused', async () => {
            const first = pool.generateUniqueToken('integration');
            const second = pool.generateUniqueToken('integration');
            assert.notEqual(first, second);
            assert.match(first, /^integration-[a-f0-9-]{36}$/);
            await Promise.all([pool.acquire(first), pool.acquire(first), pool.acquire(second)]);
            assert.equal(fixture.clients.length, 2);
            const firstId = await pool.run(first, ['CLIENT', 'ID']);
            const secondId = await pool.run(second, ['CLIENT', 'ID']);
            assert.notEqual(firstId, secondId);

            await pool.release(first);
            await assert.rejects(pool.run(first, ['PING']), /Please acquire a client/);
            await assert.rejects(pool.pipeline(first, [['PING']], false), /Please acquire a client/);
            await pool.release(first);
            await pool.release('never-acquired');
            await pool.acquire('replacement');
            assert.equal(await pool.run('replacement', ['CLIENT', 'ID']), firstId);
            assert.equal(await pool.run(second, ['CLIENT', 'ID']), secondId);
            assert.equal(fixture.clients.length, 2);
        });

        test('overflow connections are closed while idle clients remain reusable', async () => {
            await Promise.all(['first', 'second', 'overflow'].map(token => pool.acquire(token)));
            assert.equal(fixture.clients.length, 3);
            const firstId = await pool.run('first', ['CLIENT', 'ID']);
            const secondId = await pool.run('second', ['CLIENT', 'ID']);
            await pool.run('overflow', ['PING']);
            await pool.release('first');
            await pool.release('second');
            await pool.release('overflow');

            await waitFor(() => isClosed(fixture.clients[2]), 'Overflow connection was not closed');
            assert.equal(fixture.clients.filter(isClosed).length, 1);
            await pool.acquire('replacement');
            assert.ok([firstId, secondId].includes(await pool.run('replacement', ['CLIENT', 'ID'])));
            assert.equal(fixture.clients.length, 3);
        });

        test('an empty idle pool shares one connection for concurrent acquisitions', async t => {
            const empty = createFixture(backend, 0);
            t.after(() => closeFixture(empty));
            await empty.pool.initialize();
            assert.equal(empty.clients.length, 0);

            await Promise.all([empty.pool.acquire('shared'), empty.pool.acquire('shared')]);
            assert.equal(empty.clients.length, 1);
            assert.equal(await empty.pool.run('shared', ['PING']), 'PONG');
            await empty.pool.release('shared');
            await waitFor(() => empty.clients.every(isClosed), 'Zero-idle pool did not close the released client');
        });

        test('a blocking command does not prevent another acquired client from operating', async () => {
            const key = pool.generateUniqueToken('blocking');
            await pool.acquire('blocking');
            await pool.acquire('producer');
            const blocked = pool.run('blocking', ['BLPOP', key, '5']);
            assert.equal(await pool.run('producer', ['PING']), 'PONG');
            assert.equal(await pool.run('producer', ['RPUSH', key, 'item']), 1);
            assert.deepEqual(await blocked, [key, 'item']);
        });

        test('run returns strings, arrays, integers and null replies', async () => {
            const token = pool.generateUniqueToken('run');
            const key = `{${token}}:value`;
            await pool.acquire(token);
            assert.equal(await pool.run(token, ['SET', key, 'hello']), 'OK');
            assert.equal(await pool.run(token, ['GET', key]), 'hello');
            assert.deepEqual(await pool.run(token, ['MGET', key, `{${token}}:missing`]), ['hello', null]);
            assert.equal(await pool.run(token, ['INCR', `{${token}}:counter`]), 1);
            assert.equal(await pool.run(token, ['GET', `{${token}}:missing`]), null);
        });

        test('run preserves binary keys and values without changing later string replies', async () => {
            const token = pool.generateUniqueToken('binary');
            const key = Buffer.from(`{${token}}:key`);
            const value = Buffer.from([0, 255, 128, 65]);
            await pool.acquire(token);
            assert.equal(await pool.run(token, ['SET', key, value]), 'OK');
            assert.deepEqual(await pool.run(token, ['GET', key], { returnBuffers: true }), value);
            assert.deepEqual(
                await pool.run(token, ['MGET', key, `{${token}}:missing`], { returnBuffers: true }),
                [value, null]
            );
            assert.equal(await pool.run(token, ['INCR', `{${token}}:counter`], { returnBuffers: true }), 1);
            assert.equal(await pool.run(token, ['GET', key]), value.toString('utf8'));
            assert.equal(await pool.run(token, ['GET', key], { returnBuffers: false }), value.toString('utf8'));
        });

        for (const transaction of [false, true]) {
            for (const returnBuffers of [false, true]) {
                const mode = `${transaction ? 'transaction' : 'pipeline'}, buffers=${returnBuffers}`;

                test(`${mode}: preserves command order and complete reply types`, async () => {
                    const token = pool.generateUniqueToken('batch');
                    const key = Buffer.from(`{${token}}:binary`);
                    const value = Buffer.from([0, 255, 128, 65]);
                    await pool.acquire(token);
                    const results = await pool.pipeline(token, [
                        ['SET', `{${token}}:text`, 'hello'],
                        ['SET', key, value],
                        ['GET', `{${token}}:text`],
                        ['GET', key],
                        ['GET', `{${token}}:missing`],
                        ['INCR', `{${token}}:counter`],
                        ['MGET', `{${token}}:text`, key, `{${token}}:missing`]
                    ], transaction, { returnBuffers });
                    const textReply = returnBuffers ? Buffer.from('hello') : 'hello';
                    const binaryReply = returnBuffers ? value : value.toString('utf8');
                    const okReply = returnBuffers && backend !== 'RedisClientPool' ? Buffer.from('OK') : 'OK';
                    assert.deepEqual(results, [okReply, okReply, textReply, binaryReply, null, 1, [textReply, binaryReply, null]]);
                    assert.equal(await pool.run(token, ['GET', `{${token}}:text`]), 'hello');
                    assert.deepEqual(await pool.pipeline(token, [['GET', `{${token}}:text`]], transaction), ['hello']);
                });

                test(`${mode}: supports empty batches`, async () => {
                    await pool.acquire('empty');
                    assert.deepEqual(await pool.pipeline('empty', [], transaction, { returnBuffers }), []);
                });

                test(`${mode}: propagates command errors and leaves the client usable`, async () => {
                    const token = pool.generateUniqueToken('batch-error');
                    const key = `{${token}}:key`;
                    await pool.acquire(token);
                    await assert.rejects(pool.pipeline(token, [
                        ['SET', key, 'retained'],
                        ['LPUSH', key, 'wrong-type'],
                        ['GET', key]
                    ], transaction, { returnBuffers }), (error: unknown) => {
                        assert.ok(error instanceof Error);
                        const replies = 'replies' in error ? error.replies : [error];
                        assert.ok(Array.isArray(replies));
                        assert.ok(replies.some(reply => reply instanceof Error && /WRONGTYPE/.test(reply.message)));
                        return true;
                    });
                    assert.equal(await pool.run(token, ['GET', key]), 'retained');
                    assert.equal(await pool.run(token, ['PING']), 'PONG');
                });
            }
        }

        test('run propagates Redis argument and type errors without poisoning the connection', async () => {
            const token = pool.generateUniqueToken('run-error');
            const key = `{${token}}:key`;
            await pool.acquire(token);
            await assert.rejects(pool.run(token, ['GET', key, 'extra-argument']), /wrong number of arguments/i);
            await pool.run(token, ['SET', key, 'text']);
            await assert.rejects(pool.run(token, ['LPUSH', key, 'value']), /WRONGTYPE/);
            assert.equal(await pool.run(token, ['GET', key]), 'text');
        });

        test('run and pipeline reject tokens that have not been acquired', async () => {
            await assert.rejects(pool.run('missing', ['PING']), /Please acquire a client/);
            for (const transaction of [false, true]) {
                await assert.rejects(pool.pipeline('missing', [['PING']], transaction), /Please acquire a client/);
            }
        });

        test('a watched transaction reports cancellation after another client changes its key', async () => {
            const key = pool.generateUniqueToken('watched');
            await pool.acquire('watcher');
            await pool.acquire('writer');
            await pool.run('watcher', ['SET', key, 'before']);
            await pool.run('watcher', ['WATCH', key]);
            await pool.run('writer', ['SET', key, 'after']);

            if (backend === 'RedisClientPool') {
                await assert.rejects(pool.pipeline('watcher', [['GET', key]], true), /watch/i);
            }
            else {
                assert.ok(pool instanceof LUT.IORedisClientPool);
                assert.deepEqual(await pool.pipeline('watcher', [['GET', key]]), []);
            }
            assert.equal(await pool.run('watcher', ['GET', key]), 'after');
        });

        for (const dispose of [false, true]) {
            test(`${dispose ? 'asyncDispose' : 'shutdown'} closes active and idle connections and clears tokens`, async () => {
                await pool.acquire('active');
                assert.equal(await pool.run('active', ['PING']), 'PONG');
                if (dispose) {
                    await pool[Symbol.asyncDispose]();
                }
                else {
                    await pool.shutdown();
                }
                await waitFor(() => fixture.clients.every(isClosed), 'Disposal left a live connection');
                await assert.rejects(pool.run('active', ['PING']), /Please acquire a client/);
                await assert.rejects(pool.pipeline('active', [['PING']], true), /Please acquire a client/);
                await pool.shutdown();
            });
        }

        if (backend === 'RedisClientPool') {
            test('shutdown waits for a real in-flight connection attempt', async t => {
                const empty = createFixture(backend, 0);
                t.after(() => closeFixture(empty));
                await empty.pool.initialize();
                const acquisition = empty.pool.acquire('pending');
                const shutdown = empty.pool.shutdown();
                await Promise.all([acquisition, shutdown]);
                assert.equal(empty.clients.length, 1);
                await waitFor(() => empty.clients.every(isClosed), 'Shutdown missed an in-flight connection');
                await assert.rejects(empty.pool.run('pending', ['PING']), /Please acquire a client/);
            });

            test('script explicitly reports that node-redis scripting is not implemented', async () => {
                await pool.acquire('script');
                assert.throws(() => pool.script('script', 'unused.lua', [], []), /Method not implemented/);
            });
        }
        else {
            test('info reports live pool ownership, growth, release and shutdown', async () => {
                assert.ok(pool instanceof LUT.IORedisClientPool);
                assert.deepEqual(pool.info(), {
                    'Idle Size': 2, 'Current Active': 0, 'Pooled Connection': 2, 'Peak Connections': 2
                });
                await Promise.all(['first', 'second', 'third'].map(token => pool.acquire(token)));
                await Promise.all(['first', 'second', 'third'].map(token => pool.run(token, ['PING'])));
                assert.deepEqual(pool.info(), {
                    'Idle Size': 2, 'Current Active': 3, 'Pooled Connection': 0, 'Peak Connections': 1
                });
                assert.equal(pool.info()['Peak Connections'], 0);
                for (const token of ['first', 'second', 'third']) {
                    await pool.release(token);
                }
                assert.deepEqual(pool.info(), {
                    'Idle Size': 2, 'Current Active': 0, 'Pooled Connection': 2, 'Peak Connections': 0
                });
                await pool.shutdown();
                assert.deepEqual(pool.info(), {
                    'Idle Size': 2, 'Current Active': 0, 'Pooled Connection': 0, 'Peak Connections': 0
                });
            });

            test('script passes multiple keys and arguments and caches definitions per client', async t => {
                const directory = await mkdtemp(path.join(os.tmpdir(), 'redis-abstraction-'));
                t.after(() => rm(directory, { recursive: true, force: true }));
                const filename = path.join(directory, 'set-values.lua');
                const contents = [
                    "redis.call('SET', KEYS[1], ARGV[1])",
                    "redis.call('SET', KEYS[2], ARGV[2])",
                    "return {redis.call('GET', KEYS[1]), redis.call('GET', KEYS[2]), #KEYS, #ARGV}"
                ].join('\n');
                await writeFile(filename, contents);
                const prefix = pool.generateUniqueToken('script');
                const keys = [`{${prefix}}:first`, `{${prefix}}:second`];
                await pool.acquire('first');
                await pool.acquire('second');
                assert.notEqual(await pool.run('first', ['CLIENT', 'ID']), await pool.run('second', ['CLIENT', 'ID']));
                assert.deepEqual(await pool.script('first', filename, keys, ['one', 'two']), ['one', 'two', 2, 2]);

                await unlink(filename);
                assert.deepEqual(await pool.script('first', filename, keys, ['three', 'four']), ['three', 'four', 2, 2]);
                await assert.rejects(pool.script('second', filename, keys, ['five', 'six']), { code: 'ENOENT' });
                await writeFile(filename, contents);
                assert.deepEqual(await pool.script('second', filename, keys, ['five', 'six']), ['five', 'six', 2, 2]);
                await unlink(filename);

                await pool.run('first', ['SCRIPT', 'FLUSH']);
                for (const token of ['first', 'second']) {
                    assert.deepEqual(await pool.script(token, filename, keys, ['seven', 'eight']), ['seven', 'eight', 2, 2]);
                }
                assert.equal(await pool.run('second', ['GET', keys[1]]), 'eight');
            });

            test('script handles no-key replies, Lua errors and missing tokens', async t => {
                const directory = await mkdtemp(path.join(os.tmpdir(), 'redis-abstraction-'));
                t.after(() => rm(directory, { recursive: true, force: true }));
                const filename = path.join(directory, 'number.lua');
                await writeFile(filename, 'return 7');
                await assert.rejects(pool.script('missing', filename, [], []), /Please acquire a client/);
                await pool.acquire('script');
                assert.equal(await pool.script('script', filename, [], []), 7);

                const failureFile = path.join(directory, 'failure.lua');
                await writeFile(failureFile, "return redis.error_reply('integration script failure')");
                await assert.rejects(pool.script('script', failureFile, [], []), /integration script failure/);
                assert.equal(await pool.run('script', ['PING']), 'PONG');
            });
        }
    });
}

describe('IORedisClientClusterFactory', { timeout: 30_000 }, () => {
    test('creates a real standalone client through the default injector', async () => {
        const client = LUT.IORedisClientPool.IORedisClientClusterFactory(
            [ioRedisURL], Redis as any, Cluster as any, parseRedisConnectionString
        );
        assert.ok(client instanceof Redis);
        try {
            assert.equal(await client.ping(), 'PONG');
        }
        finally {
            await client.quit();
            client.disconnect();
            await waitFor(() => client.status === 'end', 'Standalone factory client did not close');
        }
    });

    test('creates an authenticated real cluster from duplicate seed endpoints', async () => {
        const client = LUT.IORedisClientPool.IORedisClientClusterFactory(
            [clusterURL, clusterURL], Redis as any, Cluster as any, parseRedisConnectionString
        );
        assert.ok(client instanceof Cluster);
        try {
            assert.equal(await client.ping(), 'PONG');
            assert.equal(client.nodes('master').length, 1);
            const info = await client.call('CLUSTER', 'INFO');
            assert.equal(typeof info, 'string');
            assert.match(String(info), /cluster_state:ok/);
            assert.equal(await client.set('factory:first-slot', 'one'), 'OK');
            assert.equal(await client.set('factory:another-slot', 'two'), 'OK');
            assert.equal(await client.get('factory:first-slot'), 'one');
            assert.equal(await client.get('factory:another-slot'), 'two');
        }
        finally {
            await client.quit();
            client.disconnect();
            await waitFor(() => client.status === 'end', 'Cluster factory client did not close');
        }
    });

    test('rejects empty connection details before opening a connection', () => {
        assert.throws(() => LUT.IORedisClientPool.IORedisClientClusterFactory(
            [], Redis as any, Cluster as any, parseRedisConnectionString
        ), /cannot be empty/);
    });

    test('supports distinct seed URLs and a custom injector with a real cluster', async () => {
        const secondSeed = new URL(clusterURL);
        secondSeed.username = 'default';
        const constructed: unknown[] = [];
        function inject<T>(Constructor: new (...args: unknown[]) => T, args: unknown[]): T {
            const client = new Constructor(...args);
            constructed.push(client);
            return client;
        }
        const client = LUT.IORedisClientPool.IORedisClientClusterFactory(
            [clusterURL, secondSeed.href], Redis as any, Cluster as any, parseRedisConnectionString, inject
        );
        assert.ok(client instanceof Cluster);
        try {
            assert.deepEqual(constructed, [client]);
            assert.equal(await client.ping(), 'PONG');
            assert.equal(client.nodes('master').length, 1);
        }
        finally {
            await client.quit();
            client.disconnect();
            await waitFor(() => client.status === 'end', 'Injected cluster client did not close');
        }
    });
});
