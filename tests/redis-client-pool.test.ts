import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as sinon from 'sinon';
import { RedisClientPool, TRedisCommonCommands } from '../source/index';

describe('RedisClientPool', () => {

    let mockRedisClient: sinon.SinonStubbedInstance<TRedisCommonCommands>;
    let sandbox: sinon.SinonSandbox;
    let createClientStub: sinon.SinonStub;

    beforeEach(() => {
        sandbox = sinon.createSandbox();
        mockRedisClient = sandbox.stub({
            quit: async () => { },
            connect: async () => { },
            close: async () => { },
            destroy: () => { },
            sendCommand: async () => { },
            withCommandOptions: () => mockRedisClient,
            multi: () => ({
                addCommand: () => { },
                exec: async () => [],
                execAsPipeline: async () => []
            }),
            isOpen: true
        } as any);
        mockRedisClient.connect.resolves();
        mockRedisClient.withCommandOptions.returns(mockRedisClient as any);
        createClientStub = sandbox.stub().returns(mockRedisClient as any)
    });

    afterEach(() => {
        sandbox.restore();
    });

    test('constructor should create idle pool clients', () => {
        const pool = new RedisClientPool(createClientStub, 5);
        assert.strictEqual(pool !== undefined, true);
        assert.equal(createClientStub.callCount, 5); // Validate that the input function is called 5 times
    });

    test('initialize should connect all pool clients', async () => {
        const pool = new RedisClientPool(createClientStub, 5);
        await pool.initialize();
        assert.equal(mockRedisClient.connect.callCount, 5);
    });

    test('initialize should swallow individual connection errors', async () => {
        mockRedisClient.connect.onFirstCall().rejects(new Error('connection failed'));
        const pool = new RedisClientPool(createClientStub, 2);

        await assert.doesNotReject(pool.initialize());
        assert.equal(mockRedisClient.connect.callCount, 2);
    });

    // test('acquire should move client from pool to active', async () => {
    //     await redisClientPool.acquire('token1');
    //     assert.ok(await redisClientPool.isClientActive('token1')); // Assuming you create a public method to check active clients
    // });

    // test('acquire should create new client if pool is empty', async () => {
    //     await redisClientPool.release('token1'); // Ensure the client is released first
    //     await redisClientPool.acquire('token1');
    //     assert.ok(await redisClientPool.isClientActive('token1'));
    // });

    // test('acquire should not acquire same token twice', async () => {
    //     await redisClientPool.acquire('token1');
    //     const firstClient = await redisClientPool.getActiveClient('token1'); // Assuming you create a public method to get active clients
    //     await redisClientPool.acquire('token1');
    //     const secondClient = await redisClientPool.getActiveClient('token1');
    //     assert.strictEqual(firstClient, secondClient);
    // });

    // test('release should return client to pool', async () => {
    //     await redisClientPool.acquire('token1');
    //     await redisClientPool.release('token1');
    //     assert.ok(!(await redisClientPool.isClientActive('token1')));
    // });

    test('release should close client if pool is full', async () => {
        const pool = new RedisClientPool(createClientStub, 0);

        assert.equal(createClientStub.callCount, 0); // No clients should be created initially
        await pool.acquire('token1');
        assert.equal(createClientStub.callCount, 1);
        await pool.release('token1');

        assert.equal(createClientStub.callCount, 1);
        assert.ok(mockRedisClient.close.called);
        assert.ok(mockRedisClient.quit.notCalled);
        assert.ok(mockRedisClient.destroy.notCalled);
    });

    test('release should fall back to quit when close is unavailable', async () => {
        const clientWithoutClose = sandbox.stub({
            quit: async () => { },
            connect: async () => { },
            destroy: () => { },
            sendCommand: async () => { },
            multi: () => ({
                exec: async () => [],
                execAsPipeline: async () => []
            }),
            isOpen: true
        } as any);
        createClientStub.returns(clientWithoutClose as any);
        const pool = new RedisClientPool(createClientStub, 0);

        await pool.acquire('token1');
        await pool.release('token1');

        assert.ok(clientWithoutClose.quit.calledOnce);
        assert.ok(clientWithoutClose.destroy.notCalled);
    });

    test('release should fall back to destroy when close and quit are unavailable', async () => {
        const destroyOnlyClient = { connect: sandbox.stub().resolves(), destroy: sandbox.stub() } as any;
        createClientStub.returns(destroyOnlyClient);
        const pool = new RedisClientPool(createClientStub, 0);

        await pool.acquire('token1');
        await pool.release('token1');

        sinon.assert.calledOnce(destroyOnlyClient.destroy);
    });

    test('release should handle release of non-existent token', async () => {
        const pool = new RedisClientPool(createClientStub, 0);
        const result = await pool.release('nonexistent');
        assert.equal(result, undefined);
    });

    test('run should pass type mapping when returnBuffers is enabled', async () => {
        mockRedisClient.sendCommand.resolves(Buffer.from('value'));
        const pool = new RedisClientPool(createClientStub, 1);
        await pool.acquire('token1');

        const result = await pool.run('token1', ['GET', 'key'], { returnBuffers: true });

        assert.ok(Buffer.isBuffer(result));
        sinon.assert.calledOnceWithExactly(mockRedisClient.sendCommand, ['GET', 'key'], {
            typeMapping: { 36: Buffer }
        });
    });

    test('run should use default string response mapping', async () => {
        mockRedisClient.sendCommand.resolves('value');
        const pool = new RedisClientPool(createClientStub, 1);
        await pool.acquire('token1');

        const result = await pool.run('token1', ['GET', 'key']);

        assert.equal(result, 'value');
        sinon.assert.calledOnceWithExactly(mockRedisClient.sendCommand, ['GET', 'key']);
    });

    test('pipeline should pass type mapping when returnBuffers is enabled', async () => {
        const pipelineContext = {
            addCommand: sandbox.stub(),
            exec: sandbox.stub().resolves([Buffer.from('value')]),
            execAsPipeline: sandbox.stub().resolves([Buffer.from('value')])
        };
        mockRedisClient.multi.returns(pipelineContext as any);
        const pool = new RedisClientPool(createClientStub, 1);
        await pool.acquire('token1');

        const result = await pool.pipeline('token1', [['GET', 'key']], true, { returnBuffers: true });

        sinon.assert.calledOnceWithExactly(mockRedisClient.withCommandOptions, {
            typeMapping: { 36: Buffer }
        });
        sinon.assert.calledOnceWithExactly(pipelineContext.addCommand, ['GET', 'key']);
        assert.strictEqual(Buffer.isBuffer(result[0]), true);
    });

    test('pipeline should execute a transaction with default response mapping', async () => {
        const pipelineContext = {
            addCommand: sandbox.stub(),
            exec: sandbox.stub().resolves(['value']),
            execAsPipeline: sandbox.stub().resolves(['pipeline-value'])
        };
        mockRedisClient.multi.returns(pipelineContext as any);
        const pool = new RedisClientPool(createClientStub, 1);
        await pool.acquire('token1');

        const result = await pool.pipeline('token1', [['GET', 'key']], true);

        assert.deepEqual(result, ['value']);
        sinon.assert.notCalled(mockRedisClient.withCommandOptions);
        sinon.assert.calledOnce(pipelineContext.exec);
    });

    test('pipeline should execute a non-transaction pipeline', async () => {
        const pipelineContext = {
            addCommand: sandbox.stub(),
            exec: sandbox.stub().resolves(['transaction-value']),
            execAsPipeline: sandbox.stub().resolves(['pipeline-value'])
        };
        mockRedisClient.multi.returns(pipelineContext as any);
        const pool = new RedisClientPool(createClientStub, 1);
        await pool.acquire('token1');

        const result = await pool.pipeline('token1', [['GET', 'key']], false);

        assert.deepEqual(result, ['pipeline-value']);
        sinon.assert.calledOnce(pipelineContext.execAsPipeline);
    });

    test('acquire should reconnect a client that is not open and ready', async () => {
        (mockRedisClient as any).isOpen = false;
        (mockRedisClient as any).isReady = false;
        const pool = new RedisClientPool(createClientStub, 0);

        await pool.acquire('token1');

        sinon.assert.calledOnce(mockRedisClient.connect);
    });

    test('release should return an active client to the idle pool', async () => {
        const pool = new RedisClientPool(createClientStub, 1);

        await pool.acquire('token1');
        await pool.release('token1');

        assert.equal(mockRedisClient.close.callCount, 0);
        assert.equal(mockRedisClient.quit.callCount, 0);
        assert.equal(mockRedisClient.destroy.callCount, 0);
    });

    test('shutdown should close pooled and active clients', async () => {
        const pool = new RedisClientPool(createClientStub, 2);
        await pool.acquire('token1');

        await pool.shutdown();

        assert.equal(mockRedisClient.close.callCount, 2);
    });

    test('asyncDispose should delegate to shutdown', async () => {
        const pool = new RedisClientPool(createClientStub, 1);

        await pool[Symbol.asyncDispose]();

        sinon.assert.calledOnce(mockRedisClient.close);
    });

    test('run should reject when the token was not acquired', async () => {
        const pool = new RedisClientPool(createClientStub, 0);

        await assert.rejects(
            pool.run('missing-token', ['GET', 'key']),
            /Please acquire a client/
        );
    });

    test('pipeline should reject when the token was not acquired', async () => {
        const pool = new RedisClientPool(createClientStub, 0);

        await assert.rejects(
            pool.pipeline('missing-token', [['GET', 'key']], true),
            /Please acquire a client/
        );
    });

    test('script should report that it is not implemented', async () => {
        const pool = new RedisClientPool(createClientStub, 0);

        assert.throws(
            () => pool.script('token1', 'script.lua', [], []),
            /Method not implemented\./
        );
    });

    test('generateUniqueToken should include the supplied prefix', () => {
        const pool = new RedisClientPool(createClientStub, 0);

        assert.match(pool.generateUniqueToken('test'), /^test-/);
    });


    // test('shutdown should close all clients and clear pools', async () => {
    //     await redisClientPool.acquire('token1');
    //     await redisClientPool.shutdown();
    //     assert.ok(!(await redisClientPool.isClientActive('token1')));
    // });

    // test('run should execute command on active client', async () => {
    //     mockRedisClient.sendCommand.resolves('result');
    //     await redisClientPool.acquire('token1');
    //     const result = await redisClientPool.run('token1', ['GET', 'key']);
    //     assert.ok(mockRedisClient.sendCommand.calledWith(['GET', 'key']));
    //     assert.equal(result, 'result');
    // });

    // test('run should throw error if token not acquired', async () => {
    //     await assert.rejects(
    //         () => redisClientPool.run('invalid', ['GET', 'key']),
    //         /Please acquire a client/
    //     );
    // });

    // test('pipeline should execute pipeline with transaction', async () => {
    //     const execStub = sandbox.stub().resolves([]);
    //     mockRedisClient.multi.returns({ exec: execStub, execAsPipeline: sandbox.stub() } as any);
    //     await redisClientPool.acquire('token1');
    //     await redisClientPool.pipeline('token1', [['SET', 'key', 'value']], true);
    //     assert.ok(execStub.called);
    // });

    // test('pipeline should throw error if token not acquired', async () => {
    //     await assert.rejects(
    //         () => redisClientPool.pipeline('invalid', [], true),
    //         /Please acquire a client/
    //     );
    // });

    // test('generateUniqueToken should generate token with prefix', () => {
    //     const token = redisClientPool.generateUniqueToken('test');
    //     assert.match(token, /^test-[a-f0-9-]+$/);
    // });

    // test('generateUniqueToken should generate unique tokens', () => {
    //     const token1 = redisClientPool.generateUniqueToken('test');
    //     const token2 = redisClientPool.generateUniqueToken('test');
    //     assert.notEqual(token1, token2);
    // });
});
