import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as sinon from 'sinon';
import { RedisClientPool, TRedisCommonCommands } from '../source/index';

describe('RedisClientPool', () => {

    let mockRedisClient: sinon.SinonStubbedInstance<TRedisCommonCommands>;
    let sandbox: sinon.SinonSandbox;
    let createClientStub: sinon.SinonStub;

    function createMockRedisClient(): sinon.SinonStubbedInstance<TRedisCommonCommands> {
        const client: sinon.SinonStubbedInstance<TRedisCommonCommands> = sandbox.stub({
            quit: async () => { },
            connect: async () => { },
            close: async () => { },
            destroy: () => { },
            sendCommand: async () => { },
            withCommandOptions: () => client,
            multi: () => ({
                addCommand: () => { },
                exec: async () => [],
                execAsPipeline: async () => []
            }),
            isOpen: true,
            isReady: true
        } as any);
        client.connect.resolves();
        client.withCommandOptions.returns(client);
        return client;
    }

    beforeEach(() => {
        sandbox = sinon.createSandbox();
        mockRedisClient = createMockRedisClient();
        createClientStub = sandbox.stub().callsFake(() =>
            createClientStub.callCount === 1 ? mockRedisClient : createMockRedisClient()
        );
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
        for (const client of createClientStub.returnValues) {
            sinon.assert.calledOnce(client.connect);
        }
    });

    test('initialize should swallow individual connection errors', async () => {
        mockRedisClient.connect.onFirstCall().rejects(new Error('connection failed'));
        const pool = new RedisClientPool(createClientStub, 2);

        await assert.doesNotReject(pool.initialize());
        for (const client of createClientStub.returnValues) {
            sinon.assert.calledOnce(client.connect);
        }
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

        for (const client of createClientStub.returnValues) {
            sinon.assert.calledOnce(client.close);
        }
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

    test('acquire should keep distinct clients per token and reuse only released clients', async () => {
        const pool = new RedisClientPool(createClientStub, 1);
        await pool.acquire('first');
        await pool.acquire('second');
        const secondClient = createClientStub.returnValues[1];
        mockRedisClient.sendCommand.resolves('first-client');
        secondClient.sendCommand.resolves('second-client');

        assert.equal(await pool.run('first', ['PING']), 'first-client');
        assert.equal(await pool.run('second', ['PING']), 'second-client');
        await pool.acquire('first');
        sinon.assert.calledTwice(createClientStub);

        await pool.release('first');
        await assert.rejects(pool.run('first', ['PING']), /Please acquire a client/);
        await pool.release('first');
        await pool.acquire('third');
        assert.equal(await pool.run('third', ['PING']), 'first-client');
        await pool.acquire('fourth');
        sinon.assert.calledThrice(createClientStub);
        sinon.assert.notCalled(secondClient.close);
    });

    test('release should close only the overflow client when the idle pool is full', async () => {
        const pool = new RedisClientPool(createClientStub, 1);
        await pool.acquire('first');
        await pool.acquire('second');
        const secondClient = createClientStub.returnValues[1];

        await pool.release('first');
        await pool.release('second');

        sinon.assert.notCalled(mockRedisClient.close);
        sinon.assert.calledOnce(secondClient.close);
        await pool.acquire('third');
        await pool.run('third', ['PING']);
        sinon.assert.calledOnce(mockRedisClient.sendCommand);
        sinon.assert.notCalled(secondClient.sendCommand);
    });

    test('concurrent acquire calls for one token should await a single connection', async () => {
        (mockRedisClient as any).isOpen = false;
        let finishConnect!: () => void;
        mockRedisClient.connect.returns(new Promise<void>(resolve => { finishConnect = resolve; }));
        const pool = new RedisClientPool(createClientStub, 0);
        let completed = 0;
        const acquisitions = [
            pool.acquire('shared').then(() => { completed += 1; }),
            pool.acquire('shared').then(() => { completed += 1; })
        ];

        await Promise.resolve();
        assert.equal(completed, 0);
        finishConnect();
        await Promise.all(acquisitions);

        sinon.assert.calledOnce(createClientStub);
        sinon.assert.calledOnce(mockRedisClient.connect);
        await pool.run('shared', ['PING']);
        sinon.assert.calledOnce(mockRedisClient.sendCommand);
        await pool.shutdown();
        sinon.assert.calledOnce(mockRedisClient.close);
    });

    test('failed concurrent acquisition should reject every waiter and allow retry', async () => {
        (mockRedisClient as any).isOpen = false;
        const error = new Error('connection failed');
        mockRedisClient.connect.rejects(error);
        const pool = new RedisClientPool(createClientStub, 0);
        await Promise.all([
            assert.rejects(pool.acquire('shared'), error),
            assert.rejects(pool.acquire('shared'), error)
        ]);

        sinon.assert.calledOnce(createClientStub);
        sinon.assert.calledOnce(mockRedisClient.close);
        await assert.rejects(pool.run('shared', ['PING']), /Please acquire a client/);
        await pool.acquire('shared');
        sinon.assert.calledTwice(createClientStub);
        await pool.run('shared', ['PING']);
        sinon.assert.calledOnce(createClientStub.returnValues[1].sendCommand);
    });

    test('acquire should report both connection and cleanup failures and allow retry', async () => {
        (mockRedisClient as any).isOpen = false;
        const connectionError = new Error('connection failed');
        const closeError = new Error('close failed');
        mockRedisClient.connect.rejects(connectionError);
        mockRedisClient.close.rejects(closeError);
        const pool = new RedisClientPool(createClientStub, 0);

        await assert.rejects(pool.acquire('token'), (error: unknown) => {
            assert.ok(error instanceof AggregateError);
            assert.deepEqual(error.errors, [connectionError, closeError]);
            return true;
        });
        await assert.rejects(pool.run('token', ['PING']), /Please acquire a client/);
        await pool.acquire('token');
        sinon.assert.calledTwice(createClientStub);
    });

    test('shutdown should wait for an in-flight acquisition and close its client', async () => {
        (mockRedisClient as any).isOpen = false;
        let finishConnect!: () => void;
        mockRedisClient.connect.returns(new Promise<void>(resolve => { finishConnect = resolve; }));
        const pool = new RedisClientPool(createClientStub, 0);
        const acquisition = pool.acquire('token');
        const shutdown = pool.shutdown();

        await Promise.resolve();
        sinon.assert.notCalled(mockRedisClient.close);
        finishConnect();
        await Promise.all([acquisition, shutdown]);

        sinon.assert.calledOnce(mockRedisClient.close);
        await assert.rejects(pool.run('token', ['PING']), /Please acquire a client/);
    });

    test('release should propagate close and quit failures without reusing the failed client', async () => {
        for (const method of ['close', 'quit'] as const) {
            const client = createMockRedisClient();
            const error = new Error(`${method} failed`);
            client[method].rejects(error);
            const availableClient = method === 'quit'
                ? { quit: client.quit, connect: client.connect, isOpen: true, isReady: true }
                : client;
            const factory = sandbox.stub().callsFake(() =>
                factory.callCount === 1 ? availableClient : createMockRedisClient()
            );
            const pool = new RedisClientPool(factory, 0);
            await pool.acquire('token');

            await assert.rejects(pool.release('token'), error);
            await assert.rejects(pool.run('token', ['PING']), /Please acquire a client/);
            await pool.acquire('token');
            sinon.assert.calledTwice(factory);
        }
    });

    test('shutdown should attempt every close and clear ownership even when one close fails', async () => {
        const pool = new RedisClientPool(createClientStub, 2);
        await pool.acquire('active');
        mockRedisClient.close.rejects(new Error('close failed'));

        await assert.doesNotReject(pool.shutdown());
        for (const client of createClientStub.returnValues) {
            sinon.assert.calledOnce(client.close);
        }
        await assert.rejects(pool.run('active', ['PING']), /Please acquire a client/);
        await pool.shutdown();
        for (const client of createClientStub.returnValues) {
            sinon.assert.calledOnce(client.close);
        }
    });

    test('run should preserve binary arguments and propagate command failures', async () => {
        const pool = new RedisClientPool(createClientStub, 1);
        await pool.acquire('token');
        const binary = Buffer.from([0, 255, 128]);
        const command = ['SET', 'key', binary];
        mockRedisClient.sendCommand.resolves('OK');

        assert.equal(await pool.run('token', command), 'OK');
        sinon.assert.calledOnceWithExactly(mockRedisClient.sendCommand, command);
        assert.strictEqual(mockRedisClient.sendCommand.firstCall.args[0][2], binary);
        const error = new Error('command failed');
        mockRedisClient.sendCommand.rejects(error);
        await assert.rejects(pool.run('token', ['GET', 'key']), error);
    });

    test('pipeline should preserve binary commands, result order, and execution failures in both modes', async () => {
        const pool = new RedisClientPool(createClientStub, 1);
        await pool.acquire('token');
        const binary = Buffer.from([0, 255, 128]);
        const commands = [['SET', 'key', binary], ['GET', 'key']];
        for (const transaction of [true, false]) {
            const batch = {
                addCommand: sandbox.stub(),
                exec: sandbox.stub().resolves(['OK', binary]),
                execAsPipeline: sandbox.stub().resolves(['OK', binary])
            };
            mockRedisClient.multi.returns(batch as any);
            assert.deepEqual(await pool.pipeline('token', commands, transaction), ['OK', binary]);
            assert.deepEqual(batch.addCommand.args, commands.map(command => [command]));
            assert.strictEqual(batch.addCommand.firstCall.args[0][2], binary);
            const error = new Error('execution failed');
            batch.exec.rejects(error);
            batch.execAsPipeline.rejects(error);
            await assert.rejects(pool.pipeline('token', commands, transaction), error);
        }
    });

    test('pipeline should execute empty batches in both modes including buffer options', async () => {
        const pool = new RedisClientPool(createClientStub, 1);
        await pool.acquire('token');
        for (const transaction of [true, false]) {
            const batch = {
                addCommand: sandbox.stub(),
                exec: sandbox.stub().resolves([]),
                execAsPipeline: sandbox.stub().resolves([])
            };
            mockRedisClient.multi.returns(batch as any);
            assert.deepEqual(await pool.pipeline('token', [], transaction, { returnBuffers: true }), []);
            sinon.assert.notCalled(batch.addCommand);
            sinon.assert.calledOnce(transaction ? batch.exec : batch.execAsPipeline);
        }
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
