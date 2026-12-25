import * as tc from 'testcontainers';
import Redis, { Cluster } from 'ioredis';
import { createClient } from 'redis';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import * as LUT from '../dist/index.js';

let redisContainer1: tc.StartedTestContainer;
let nodeRedisPool: LUT.IRedisClientPool;

let redisContainer2: tc.StartedTestContainer;
let ioRedisPool: LUT.IRedisClientPool;

function parseRedisConnectionString(connectionString: string) {
    //Used to parse the connection string and return components of the same 
    //Refer:ioredis/built/utils/index.js parseURL function for more details
    //This is just a mock implementation, you can enhance it as per your needs.
    return {
        password: ""
    };
}

before(async () => {
    redisContainer1 = await new tc.GenericContainer('redis')
        .withExposedPorts(6379)
        .start();
    const singleNodeRedisConnectionString1 = `redis://${redisContainer1.getHost()}:${redisContainer1.getMappedPort(6379)}`;
    const connectionInjector1 = () => createClient({ url: singleNodeRedisConnectionString1 });
    nodeRedisPool = new LUT.RedisClientPool<LUT.TRedisCommonCommands>(connectionInjector1 as any);
    await (nodeRedisPool as LUT.RedisClientPool<LUT.TRedisCommonCommands>).initialize();

    redisContainer2 = await new tc.GenericContainer('redis')
        .withExposedPorts(6379)
        .start();
    const singleNodeRedisConnectionString2 = `redis://${redisContainer2.getHost()}:${redisContainer2.getMappedPort(6379)}`;
    const connectionInjector2 = () => LUT.IORedisClientPool.IORedisClientClusterFactory([singleNodeRedisConnectionString2], Redis as any, Cluster as any, parseRedisConnectionString);
    ioRedisPool = new LUT.IORedisClientPool<LUT.TIORedisCommonCommands>(connectionInjector2);
});

after(async () => {
    if (nodeRedisPool !== undefined) {
        await nodeRedisPool.shutdown();
    }
    if (redisContainer1 !== undefined) {
        await redisContainer1.stop();
    }
    if (ioRedisPool !== undefined) {
        await ioRedisPool.shutdown();
    }
    if (redisContainer2 !== undefined) {
        await redisContainer2.stop();
    }
});

test('RedisClientPool: acquire and release a client', async () => {
    const token = nodeRedisPool.generateUniqueToken('test');
    await nodeRedisPool.acquire(token);
    await nodeRedisPool.release(token);
});

test('RedisClientPool: run a command', async () => {
    const token = nodeRedisPool.generateUniqueToken('test');
    await nodeRedisPool.acquire(token);
    await nodeRedisPool.run(token, ['set', 'foo', 'bar']);
    const value = await nodeRedisPool.run(token, ['get', 'foo']);
    assert.equal(value, 'bar');
    await nodeRedisPool.release(token);
});

test('RedisClientPool: return bulk strings as buffers when requested', async () => {
    const token = nodeRedisPool.generateUniqueToken('test');
    await nodeRedisPool.acquire(token);
    await nodeRedisPool.run(token, ['set', 'buffer-value', 'hello']);

    const stringValue = await nodeRedisPool.run(token, ['get', 'buffer-value']);
    const bufferValue = await nodeRedisPool.run(token, ['get', 'buffer-value'], { returnBuffers: true });

    assert.equal(stringValue, 'hello');
    assert.ok(Buffer.isBuffer(bufferValue));
    assert.equal(bufferValue.toString('utf8'), 'hello');
    await nodeRedisPool.release(token);
});

test('RedisClientPool: run pipeline commands', async () => {
    const token = nodeRedisPool.generateUniqueToken('test');
    await nodeRedisPool.acquire(token);
    const results = await nodeRedisPool.pipeline(token, [
        ['set', 'a', '1'],
        ['set', 'b', '2'],
        ['get', 'a'],
        ['get', 'b']
    ], false);
    assert.equal(results[2], '1');
    assert.equal(results[3], '2');
    await nodeRedisPool.release(token);
});

test('RedisClientPool: run transaction pipeline', async () => {
    const token = nodeRedisPool.generateUniqueToken('test');
    await nodeRedisPool.acquire(token);
    const results = await nodeRedisPool.pipeline(token, [
        ['set', 'x', '10'],
        ['get', 'x']
    ], true);
    assert.equal(results[1], '10');
    await nodeRedisPool.release(token);
});

test('RedisClientPool: return pipeline bulk strings as buffers when requested', async () => {
    const token = nodeRedisPool.generateUniqueToken('test');
    await nodeRedisPool.acquire(token);
    await nodeRedisPool.run(token, ['set', 'pipeline-buffer-value', 'hello']);

    const results = await nodeRedisPool.pipeline(token, [
        ['get', 'pipeline-buffer-value']
    ], false, { returnBuffers: true });

    assert.ok(Buffer.isBuffer(results[0]));
    assert.equal(results[0].toString('utf8'), 'hello');
    await nodeRedisPool.release(token);
});

test('IORedisClientPool: acquire and release a client', async () => {
    const token = ioRedisPool.generateUniqueToken('test');
    await ioRedisPool.acquire(token);
    await ioRedisPool.release(token);
});

test('IORedisClientPool: run a command', async () => {
    const token = ioRedisPool.generateUniqueToken('test');
    await ioRedisPool.acquire(token);
    await ioRedisPool.run(token, ['set', 'foo', 'bar']);
    const value = await ioRedisPool.run(token, ['get', 'foo']);
    assert.equal(value, 'bar');
    await ioRedisPool.release(token);
});

test('IORedisClientPool: return bulk strings as buffers when requested', async () => {
    const token = ioRedisPool.generateUniqueToken('test');
    await ioRedisPool.acquire(token);
    await ioRedisPool.run(token, ['set', 'ioredis-buffer-value', 'hello']);

    const stringValue = await ioRedisPool.run(token, ['get', 'ioredis-buffer-value']);
    const bufferValue = await ioRedisPool.run(
        token,
        ['get', 'ioredis-buffer-value'],
        { returnBuffers: true }
    );

    assert.equal(stringValue, 'hello');
    assert.ok(Buffer.isBuffer(bufferValue));
    assert.equal(bufferValue.toString('utf8'), 'hello');
    await ioRedisPool.release(token);
});

test('IORedisClientPool: run pipeline commands', async () => {
    const token = ioRedisPool.generateUniqueToken('test');
    await ioRedisPool.acquire(token);
    const results = await ioRedisPool.pipeline(token, [
        ['set', 'a', '1'],
        ['set', 'b', '2'],
        ['get', 'a'],
        ['get', 'b']
    ], false);
    assert.equal(results[2], '1');
    assert.equal(results[3], '2');
    await ioRedisPool.release(token);
});

test('IORedisClientPool: run transaction pipeline', async () => {
    const token = ioRedisPool.generateUniqueToken('test');
    await ioRedisPool.acquire(token);
    const results = await ioRedisPool.pipeline(token, [
        ['set', 'x', '10'],
        ['get', 'x']
    ], true);
    assert.equal(results[1], '10');
    await ioRedisPool.release(token);
});

test('IORedisClientPool: return pipeline bulk strings as buffers when requested', async () => {
    const token = ioRedisPool.generateUniqueToken('test');
    await ioRedisPool.acquire(token);
    await ioRedisPool.run(token, ['set', 'pipeline-buffer-value', 'hello']);

    const results = await ioRedisPool.pipeline(token, [
        ['get', 'pipeline-buffer-value']
    ], false, { returnBuffers: true });

    assert.ok(Buffer.isBuffer(results[0]));
    assert.equal(results[0].toString('utf8'), 'hello');
    await ioRedisPool.release(token);
});

test('IORedisClientPool: execute and reuse a Lua script', async () => {
    const tempDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'redis-abstraction-'));
    const scriptPath = path.join(tempDirectory, 'get-value.lua');

    try {
        await fs.promises.writeFile(
            scriptPath,
            "return redis.call('GET', KEYS[1])",
            'utf8'
        );
        const token = ioRedisPool.generateUniqueToken('script');
        await ioRedisPool.acquire(token);
        await ioRedisPool.run(token, ['set', 'script-key', 'script-value']);

        const firstResult = await ioRedisPool.script(token, scriptPath, ['script-key'], []);
        const secondResult = await ioRedisPool.script(token, scriptPath, ['script-key'], []);

        assert.equal(firstResult, 'script-value');
        assert.equal(secondResult, 'script-value');
        await ioRedisPool.release(token);
    }
    finally {
        await fs.promises.rm(tempDirectory, { recursive: true, force: true });
    }
});

test('Redis pools reject commands and pipelines with invalid Redis arguments', async () => {
    const nodeToken = nodeRedisPool.generateUniqueToken('node-error');
    await nodeRedisPool.acquire(nodeToken);
    await assert.rejects(nodeRedisPool.run(nodeToken, ['get']));
    await assert.rejects(nodeRedisPool.pipeline(nodeToken, [['get']], true));
    await nodeRedisPool.release(nodeToken);

    const ioToken = ioRedisPool.generateUniqueToken('io-error');
    await ioRedisPool.acquire(ioToken);
    await assert.rejects(ioRedisPool.run(ioToken, ['get']));
    await assert.rejects(ioRedisPool.pipeline(ioToken, [['get']], true));
    await ioRedisPool.release(ioToken);
});

test('Pools reject operations when a token has not been acquired and shutdown closes the pool', async () => {
    await assert.rejects(
        nodeRedisPool.run('missing-node-token', ['get', 'key']),
        /Please acquire a client/
    );
    await assert.rejects(
        ioRedisPool.run('missing-io-token', ['get', 'key']),
        /Please acquire a client/
    );

    const connectionString = `redis://${redisContainer2.getHost()}:${redisContainer2.getMappedPort(6379)}`;
    const standalonePool = new LUT.IORedisClientPool(
        () => LUT.IORedisClientPool.IORedisClientClusterFactory(
            [connectionString],
            Redis as any,
            Cluster as any,
            parseRedisConnectionString
        )
    );
    await standalonePool.acquire('shutdown-token');
    await assert.doesNotReject(standalonePool.shutdown());
});

test('IORedisClientPool factory creates standalone and cluster clients', () => {
    class StandaloneRedis {
        connection: string;
        constructor(connection: string) {
            this.connection = connection;
        }
    }
    class RedisCluster {
        connections: string[];
        options: unknown;
        constructor(connections: string[], options: unknown) {
            this.connections = connections;
            this.options = options;
        }
    }

    const standalone = LUT.IORedisClientPool.IORedisClientClusterFactory(
        ['redis://standalone'],
        StandaloneRedis as any,
        RedisCluster as any,
        () => ({ password: '' })
    );
    assert.ok(standalone instanceof StandaloneRedis);

    const cluster = LUT.IORedisClientPool.IORedisClientClusterFactory(
        ['rediss://one:6379', 'rediss://two:6379'],
        StandaloneRedis as any,
        RedisCluster as any,
        () => ({ password: 'secret' })
    );
    assert.ok(cluster instanceof RedisCluster);
});
