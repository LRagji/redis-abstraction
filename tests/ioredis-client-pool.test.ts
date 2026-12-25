import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert';
import sinon from 'sinon';
import { IORedisClientPool, TIORedisCommonCommands } from '../source/index';
import crypto from 'node:crypto';
import fs from 'fs';

describe('IORedisClientPool', () => {

    let redisFactory: sinon.SinonStub;
    const multiResult = "MMockResult";
    const pipelineResult = "PMockResult";

    function createClientClass(construct: sinon.SinonSpy) {
        return class {
            [command: string]: TIORedisCommonCommands[string];
            subscribe = sinon.stub().resolves();
            unsubscribe = sinon.stub().resolves();
            on = sinon.stub().returnsThis();
            off = sinon.stub().returnsThis();
            quit = sinon.stub().resolves();
            disconnect = sinon.stub();
            multi = sinon.stub();
            pipeline = sinon.stub();
            exec = sinon.stub().resolves([]);
            defineCommand = sinon.stub();
            call = sinon.stub().resolves();
            callBuffer = sinon.stub().resolves();

            constructor(...args: unknown[]) {
                construct(...args);
            }
        };
    }

    afterEach(() => {
        sinon.resetBehavior();
        sinon.resetHistory();
        sinon.restore();
    });

    beforeEach(() => {
        redisFactory = sinon.stub().callsFake(() => {
            return {
                objectId: crypto.randomUUID(),
                quit: sinon.stub().resolves({}),
                disconnect: sinon.stub(),
                call: sinon.stub(),
                callBuffer: sinon.stub(),
                multi: sinon.stub().returns({
                    call: sinon.stub(),
                    callBuffer: sinon.stub(),
                    exec: sinon.stub().returns([[null, multiResult]])
                }),
                pipeline: sinon.stub().returns({
                    call: sinon.stub(),
                    callBuffer: sinon.stub(),
                    exec: sinon.stub().returns([[null, pipelineResult]])
                }),
                defineCommand: sinon.stub()
            };
        });
    })

    describe('calling constructor', () => {
        it('should preemptively create redis pool connections with default pool size', async () => {
            const target = new IORedisClientPool(redisFactory);
            assert.strictEqual(target != null, true);
            assert.strictEqual(redisFactory.callCount, 6);
        })

        it('should preemptively create redis pool connections with specified pool size', async () => {
            const poolSize = 3;
            const target = new IORedisClientPool(redisFactory, poolSize);
            assert.strictEqual(target != null, true);
            assert.strictEqual(redisFactory.callCount, poolSize);
        })

        it('should not preemptively create redis pool connections when pool size set to zero', async () => {
            const poolSize = 0;
            const target = new IORedisClientPool(redisFactory, poolSize);
            assert.strictEqual(target != null, true);
            assert.strictEqual(redisFactory.callCount, poolSize);
        })

        it('should throw error when redis factory method throws error', async () => {
            const error = new Error("Something went wrong");
            const redisFactory = sinon.stub().throws(error);
            assert.throws(() => new IORedisClientPool(redisFactory), error);
        })

        it('should preemptively create floor of redis pool connections when pool size set to floating number', async () => {
            const poolSize = 2.8;
            const target = new IORedisClientPool(redisFactory, poolSize);
            assert.strictEqual(target != null, true);
            assert.strictEqual(redisFactory.callCount, 2);
        })

        it('should not preemptively create redis pool connections when pool size set to negative number', async () => {
            const poolSize = -4.6;
            const target = new IORedisClientPool(redisFactory, poolSize);
            assert.strictEqual(target != null, true);
            assert.strictEqual(redisFactory.callCount, 0);
        })
    })

    describe('calling acquire', () => {
        it('should isolate active tokens and reuse a released client without duplicating it', async () => {
            const target = new IORedisClientPool(redisFactory, 1);
            await Promise.all([target.acquire('first'), target.acquire('first'), target.acquire('second')]);
            sinon.assert.calledTwice(redisFactory);
            const [first, second] = redisFactory.returnValues;
            first.call.resolves('first-client');
            second.call.resolves('second-client');
            assert.strictEqual(await target.run('first', ['PING']), 'first-client');
            assert.strictEqual(await target.run('second', ['PING']), 'second-client');

            await target.release('first');
            await assert.rejects(target.run('first', ['PING']), /Please acquire a client/);
            await target.release('first');
            await target.acquire('third');
            assert.strictEqual(await target.run('third', ['PING']), 'first-client');
            await target.acquire('fourth');
            sinon.assert.calledThrice(redisFactory);
            sinon.assert.notCalled(second.quit);
        })

        it('should create single redis connection when pool is empty for a unique token', async () => {
            const poolSize = 0, token = Math.random().toString();
            const target = new IORedisClientPool(redisFactory, poolSize);
            assert.strictEqual(redisFactory.callCount, 0);
            await target.acquire(token);
            assert.strictEqual(redisFactory.callCount, 1);
        })

        it('should not create new redis connections when there are existing free connections in pool for a unique token', async () => {
            const poolSize = 5, token = Math.random().toString();
            const target = new IORedisClientPool(redisFactory, poolSize);
            await target.acquire(token);
            assert.strictEqual(redisFactory.callCount, poolSize);
        })

        it('should not create new redis connections for existing token before release is called', async () => {
            const poolSize = 0, token = Math.random().toString();
            const target = new IORedisClientPool(redisFactory, poolSize);
            assert.strictEqual(redisFactory.callCount, 0);
            await target.acquire(token);
            assert.strictEqual(redisFactory.callCount, 1);
            await target.acquire(token);
            assert.strictEqual(redisFactory.callCount, 1);
        })
    })

    describe('calling release', () => {
        it('should close only the overflow client and keep the released idle client reusable', async () => {
            const target = new IORedisClientPool(redisFactory, 1);
            await target.acquire('first');
            await target.acquire('second');
            const [first, second] = redisFactory.returnValues;

            await target.release('first');
            await target.release('second');
            sinon.assert.notCalled(first.quit);
            sinon.assert.calledOnce(second.quit);
            sinon.assert.calledOnce(second.disconnect);
            await target.acquire('third');
            await target.run('third', ['PING']);
            sinon.assert.calledOnce(first.call);
            sinon.assert.notCalled(second.call);
        })

        it('should propagate quit failures and not reuse the released client', async () => {
            const target = new IORedisClientPool(redisFactory, 0);
            await target.acquire('token');
            const client = redisFactory.returnValues[0];
            const error = new Error('quit failed');
            client.quit.rejects(error);

            await assert.rejects(target.release('token'), error);
            await assert.rejects(target.run('token', ['PING']), /Please acquire a client/);
            await target.acquire('token');
            sinon.assert.calledTwice(redisFactory);
        })

        it('should dispose connection which are created more than the pool size', async () => {
            const poolSize = 0, token = Math.random().toString();
            const target = new IORedisClientPool(redisFactory, poolSize);
            assert.strictEqual(redisFactory.callCount, 0);
            await target.acquire(token);  //set active redis client for token
            assert.strictEqual(redisFactory.callCount, 1);
            await target.release(token);
            assert.strictEqual(redisFactory.returnValues[0].quit.callCount, 1);
            assert.strictEqual(redisFactory.returnValues[0].disconnect.callCount, 1);
        })

        it('should not dispose connection when its under pool size ', async () => {
            const token = Math.random().toString();
            const target = new IORedisClientPool(redisFactory);
            assert.strictEqual(redisFactory.callCount, 6);
            await target.acquire(token);
            await target.release(token);
            assert.strictEqual(redisFactory.callCount, 6);
            redisFactory.returnValues.forEach((stubbedRedisInstance) => {
                assert.strictEqual(stubbedRedisInstance.quit.callCount, 0);
                assert.strictEqual(stubbedRedisInstance.disconnect.callCount, 0);
            });
        })

        it('should not dispose connection when non existing token is passed', async () => {
            let token = Math.random().toString();
            const target = new IORedisClientPool(redisFactory, 0);
            assert.strictEqual(redisFactory.callCount, 0);
            await target.acquire(token);
            assert.strictEqual(redisFactory.callCount, 1);
            await target.release("A token which does not exists");
            redisFactory.returnValues.forEach((stubbedRedisInstance) => {
                assert.strictEqual(stubbedRedisInstance.quit.callCount, 0);
                assert.strictEqual(stubbedRedisInstance.disconnect.callCount, 0);
            });
        })
    })

    describe('calling run', () => {
        it('should return command results, preserve binary arguments and propagate failures in both modes', async () => {
            const target = new IORedisClientPool(redisFactory, 1);
            await target.acquire('token');
            const client = redisFactory.returnValues[0];
            const binary = Buffer.from([0, 255, 128]);
            const command: Array<string | Buffer> = ['SET', 'key', binary];
            for (const returnBuffers of [false, true]) {
                const call = returnBuffers ? client.callBuffer : client.call;
                const result = returnBuffers ? binary : 'OK';
                call.resolves(result);
                assert.strictEqual(await target.run('token', command, { returnBuffers }), result);
                sinon.assert.calledOnceWithExactly(call, 'SET', 'key', binary);
                assert.strictEqual(call.firstCall.args[2], binary);
                const error = new Error('command failed');
                call.rejects(error);
                await assert.rejects(target.run('token', command, { returnBuffers }), error);
            }
            assert.deepStrictEqual(command, ['SET', 'key', binary]);
        })

        it('should invoke redis call method when valid token and commands passed', async () => {
            const poolSize = 5, token = Math.random().toString(), commandArgs = ["set", "key", "value"];
            const target = new IORedisClientPool(redisFactory, poolSize);
            await target.acquire(token);
            await target.run(token, commandArgs);
            const redisConnections = Array.from(redisFactory.returnValues);
            const redisClientStub = redisConnections.pop();
            sinon.assert.calledOnceWithExactly(redisClientStub.call, 'set', 'key', 'value');
            redisConnections.forEach((stubbedRedisInstance) => {
                assert.strictEqual(stubbedRedisInstance.call.callCount, 0);
            });
        })

        it('should throw error when token is not acquired', async () => {
            const poolSize = 5, commandArgs = ["set", "key", "value"];
            const error = new Error("Please acquire a client with proper token");
            let token = Math.random().toString();
            const target = new IORedisClientPool(redisFactory, poolSize);
            await assert.rejects(target.run(token, commandArgs), error);
            redisFactory.returnValues.forEach((stubbedRedisInstance) => {
                assert.strictEqual(stubbedRedisInstance.call.callCount, 0);
            });
        })

        it('should invoke callBuffer when returnBuffers is enabled', async () => {
            const target = new IORedisClientPool(redisFactory, 1);
            const commandArgs: Array<string | Buffer> = ['get', 'key'];
            await target.acquire('token');

            await target.run('token', commandArgs, { returnBuffers: true });

            const redisClientStub = redisFactory.returnValues[0];
            sinon.assert.calledOnceWithExactly(redisClientStub.callBuffer, 'get', 'key');
            sinon.assert.notCalled(redisClientStub.call);
            assert.deepStrictEqual(commandArgs, ['get', 'key']);
        })

        it('should invoke callBuffer for every command in a buffered transaction', async () => {
            const target = new IORedisClientPool(redisFactory, 1);
            await target.acquire('token');

            const transaction = redisFactory.returnValues[0].multi();
            transaction.exec.resolves([[null, Buffer.from('value')]]);

            const result = await target.pipeline('token', [['get', 'key'], ['hget', 'hash', 'field']], true, { returnBuffers: true });

            sinon.assert.calledWithExactly(transaction.callBuffer, 'get', 'key');
            sinon.assert.calledWithExactly(transaction.callBuffer, 'hget', 'hash', 'field');
            assert.strictEqual(Buffer.isBuffer(result[0]), true);
        })

        it('should invoke callBuffer for every command in a buffered pipeline', async () => {
            const target = new IORedisClientPool(redisFactory, 1);
            await target.acquire('token');

            const pipeline = redisFactory.returnValues[0].pipeline();
            pipeline.exec.resolves([[null, Buffer.from('value')]]);

            const result = await target.pipeline('token', [['get', 'key']], false, { returnBuffers: true });

            sinon.assert.calledWithExactly(pipeline.callBuffer, 'get', 'key');
            assert.strictEqual(Buffer.isBuffer(result[0]), true);
        })
    })


    describe('calling pipeline', () => {
        it('should preserve result order and binary arguments in all pipeline modes', async () => {
            const target = new IORedisClientPool(redisFactory, 1);
            await target.acquire('token');
            const client = redisFactory.returnValues[0];
            const binary = Buffer.from([0, 255, 128]);
            const commands: Array<Array<string | Buffer>> = [['SET', 'key', binary], ['GET', 'key']];
            for (const transaction of [true, false]) {
                for (const returnBuffers of [false, true]) {
                    const batch = { call: sinon.stub(), callBuffer: sinon.stub(), exec: sinon.stub().resolves([[null, 'OK'], [null, binary]]) };
                    const factory = transaction ? client.multi : client.pipeline;
                    factory.resetHistory();
                    factory.returns(batch);
                    assert.deepStrictEqual(
                        await target.pipeline('token', commands, transaction, { returnBuffers }),
                        ['OK', binary]
                    );
                    sinon.assert.calledOnceWithExactly(factory, []);
                    if (returnBuffers) {
                        assert.deepStrictEqual(batch.callBuffer.args, [['SET', 'key', binary], ['GET', 'key']]);
                        assert.strictEqual(batch.callBuffer.firstCall.args[2], binary);
                    }
                    else {
                        sinon.assert.notCalled(batch.callBuffer);
                        assert.deepStrictEqual(batch.call.args, [['SET', 'key', binary], ['GET', 'key']]);
                        assert.strictEqual(batch.call.firstCall.args[2], binary);
                    }
                }
            }
        })

        it('should handle empty batches and null execution results in all pipeline modes', async () => {
            const target = new IORedisClientPool(redisFactory, 1);
            await target.acquire('token');
            const client = redisFactory.returnValues[0];
            for (const transaction of [true, false]) {
                for (const returnBuffers of [false, true]) {
                    const batch = { call: sinon.stub(), callBuffer: sinon.stub(), exec: sinon.stub().resolves([]) };
                    (transaction ? client.multi : client.pipeline).returns(batch);
                    assert.deepStrictEqual(await target.pipeline('token', [], transaction, { returnBuffers }), []);
                    sinon.assert.notCalled(batch.callBuffer);
                    sinon.assert.notCalled(batch.call);
                    batch.exec.resolves(null);
                    assert.deepStrictEqual(
                        await target.pipeline('token', [['GET', 'key']], transaction, { returnBuffers }),
                        []
                    );
                }
            }
        })

        it('should propagate execution rejections and errors after successful results in all modes', async () => {
            const target = new IORedisClientPool(redisFactory, 1);
            await target.acquire('token');
            const client = redisFactory.returnValues[0];
            const error = new Error('batch failed');
            for (const transaction of [true, false]) {
                for (const returnBuffers of [false, true]) {
                    const batch = { call: sinon.stub(), callBuffer: sinon.stub(), exec: sinon.stub().rejects(error) };
                    (transaction ? client.multi : client.pipeline).returns(batch);
                    await assert.rejects(target.pipeline('token', [['GET', 'key']], transaction, { returnBuffers }), error);
                    batch.exec.resolves([[null, 'OK'], [error, null]]);
                    await assert.rejects(
                        target.pipeline('token', [['SET', 'key', 'value'], ['GET', 'key']], transaction, { returnBuffers }),
                        error
                    );
                }
            }
        })

        it('should invoke redis multi method when transaction is set to true', async () => {
            const poolSize = 1, token = Math.random().toString(), commandArgs = [["hset", "key", "value"]];
            const target = new IORedisClientPool(redisFactory, poolSize);
            await target.acquire(token);
            const result = await target.pipeline(token, commandArgs, true);
            sinon.assert.calledOnceWithExactly(redisFactory.returnValues[0].multi, []);
            sinon.assert.calledOnceWithExactly(redisFactory.returnValues[0].multi.returnValues[0].call, 'hset', 'key', 'value');
            assert.deepEqual(result, [multiResult]);
        })

        it('should throw error when multi method return an error', async () => {
            const error = new Error("Something went wrong");
            const multiStub = sinon.stub().returns({ call: sinon.stub(), exec: sinon.stub().returns([[error, multiResult]]) });
            const redisStub = sinon.stub().returns({ multi: multiStub });
            const poolSize = 1, token = Math.random().toString(), commandArgs = [["hset", "key", "value"]];
            const target = new IORedisClientPool(redisStub, poolSize);
            await target.acquire(token);
            await assert.rejects(target.pipeline(token, commandArgs), error);
            sinon.assert.calledOnceWithExactly(redisStub.returnValues[0].multi, []);
        })

        it('should invoke redis pipeline method when transaction is set to false', async () => {
            const poolSize = 1, token = Math.random().toString(), commandArgs = [["hset", "key", "value"]];
            const target = new IORedisClientPool(redisFactory, poolSize);
            await target.acquire(token);
            const result = await target.pipeline(token, commandArgs, false);
            sinon.assert.calledOnceWithExactly(redisFactory.returnValues[0].pipeline, []);
            sinon.assert.calledOnceWithExactly(redisFactory.returnValues[0].pipeline.returnValues[0].call, 'hset', 'key', 'value');
            assert.deepEqual(result, [pipelineResult]);
        })

        it('should throw error when pipeline method return an error', async () => {
            const error = new Error("Something went wrong");
            const pipelineStub = sinon.stub().returns({ call: sinon.stub(), exec: sinon.stub().returns([[error, multiResult]]) });
            const redisStub = sinon.stub().returns({ pipeline: pipelineStub });
            const poolSize = 1, token = Math.random().toString(), commandArgs = [["hset", "key", "value"]];
            const target = new IORedisClientPool(redisStub, poolSize);
            await target.acquire(token);
            await assert.rejects(target.pipeline(token, commandArgs, false), error);
            sinon.assert.calledOnceWithExactly(redisStub.returnValues[0].pipeline, []);
        })

        it('should throw error when no token found in active redis client', async () => {
            const error = new Error("Please acquire a client with proper token");
            const poolSize = 1, token = Math.random().toString(), commandArgs = [["hset", "key", "value"]];
            const target = new IORedisClientPool(redisFactory, poolSize);
            await assert.rejects(target.pipeline(token, commandArgs), error);
            sinon.assert.notCalled(redisFactory.returnValues[0].multi);
        })
    })

    describe('calling generateUniqueToken', () => {
        it('should return unique token with prefix provided', () => {
            const prefix = "task";
            const target = new IORedisClientPool(redisFactory, 0);
            const result1 = target.generateUniqueToken(prefix);
            const result2 = target.generateUniqueToken(prefix);
            assert.strictEqual(result1.length > (prefix.length + 1), true);
            assert.strictEqual(result1.split("-")[0], prefix);
            assert.strictEqual(result2.length > (prefix.length + 1), true);
            assert.strictEqual(result2.split("-")[0], prefix);
            assert.notStrictEqual(result1, result2);
        })
    })

    describe('calling lifecycle and factory helpers', () => {
        it('should attempt every quit and clear ownership when one quit fails', async () => {
            const target = new IORedisClientPool(redisFactory, 2);
            await target.acquire('active');
            redisFactory.returnValues[0].quit.rejects(new Error('quit failed'));

            await assert.doesNotReject(target.shutdown());
            for (const client of redisFactory.returnValues) {
                sinon.assert.calledOnce(client.quit);
            }
            sinon.assert.calledOnce(redisFactory.returnValues[1].disconnect);
            await assert.rejects(target.run('active', ['PING']), /Please acquire a client/);
            assert.strictEqual(target.info()['Current Active'], 0);
            assert.strictEqual(target.info()['Pooled Connection'], 0);
            await target.shutdown();
            for (const client of redisFactory.returnValues) {
                sinon.assert.calledOnce(client.quit);
            }
        })

        it('should invoke the supplied constructors without a custom instance injector', () => {
            const standaloneConstructor = sinon.spy();
            const clusterConstructor = sinon.spy();
            const RedisClass = createClientClass(standaloneConstructor);
            const ClusterClass = createClientClass(clusterConstructor);
            const parseURL = sinon.stub().returns({ password: 'test-password' });

            const standalone = IORedisClientPool.IORedisClientClusterFactory(['redis://one'], RedisClass, ClusterClass, parseURL);
            assert.ok(standalone instanceof RedisClass);
            sinon.assert.calledOnceWithExactly(standaloneConstructor, 'redis://one');
            sinon.assert.notCalled(parseURL);
            const clustered = IORedisClientPool.IORedisClientClusterFactory(
                ['redis://one', 'redis://two'], RedisClass, ClusterClass, parseURL
            );
            assert.ok(clustered instanceof ClusterClass);
            sinon.assert.calledOnce(clusterConstructor);
            sinon.assert.calledOnceWithExactly(parseURL, 'redis://one');
            assert.deepStrictEqual(clusterConstructor.firstCall.args[0], ['redis://one', 'redis://two']);
            const options = clusterConstructor.firstCall.args[1];
            assert.deepStrictEqual(options.redisOptions, {
                tls: undefined,
                password: 'test-password',
                maxRedirections: 32
            });
            const callback = sinon.stub();
            options.dnsLookup('redis-host', callback);
            sinon.assert.calledOnceWithExactly(callback, null, 'redis-host');
        })

        it('should select a cluster for duplicate endpoints and deduplicate them', () => {
            const standaloneConstructor = sinon.spy();
            const clusterConstructor = sinon.spy();
            const RedisClass = createClientClass(standaloneConstructor);
            const ClusterClass = createClientClass(clusterConstructor);
            const parseURL = sinon.stub().returns({ password: undefined });
            IORedisClientPool.IORedisClientClusterFactory(
                ['rediss://one', 'rediss://one'], RedisClass, ClusterClass, parseURL
            );

            sinon.assert.notCalled(standaloneConstructor);
            sinon.assert.calledOnce(clusterConstructor);
            assert.deepStrictEqual(clusterConstructor.firstCall.args[0], ['rediss://one']);
            assert.deepStrictEqual(clusterConstructor.firstCall.args[1].redisOptions.tls, {});
            assert.strictEqual(clusterConstructor.firstCall.args[1].redisOptions.password, undefined);
        })

        it('should initialize without opening lazy ioredis connections', async () => {
            const target = new IORedisClientPool(redisFactory, 0);
            await target.initialize();
        })

        it('should shutdown pooled and active clients', async () => {
            const target = new IORedisClientPool(redisFactory, 2);
            await target.acquire('token');
            await target.shutdown();

            redisFactory.returnValues.forEach((client: any) => {
                sinon.assert.calledOnce(client.quit);
                sinon.assert.calledOnce(client.disconnect);
            });
        })

        it('should dispose through asyncDispose', async () => {
            const target = new IORedisClientPool(redisFactory, 1);
            const shutdown = sinon.spy(target, 'shutdown');

            await target[Symbol.asyncDispose]();

            sinon.assert.calledOnce(shutdown);
        })

        it('should reject a command with a non-string command name', async () => {
            const target = new IORedisClientPool(redisFactory, 1);
            await target.acquire('token');

            await assert.rejects(target.run('token', [Buffer.from('get'), 'key']));
        })

        it('should reject a pipeline with a non-string command name', async () => {
            const target = new IORedisClientPool(redisFactory, 1);
            await target.acquire('token');

            for (const returnBuffers of [false, true]) {
                await assert.rejects(
                    target.pipeline('token', [[Buffer.from('get'), 'key']], true, { returnBuffers }),
                    /Redis command name must be a string/
                );
            }
        })

        it('should report pool information and reset the peak counter', async () => {
            const target = new IORedisClientPool(redisFactory, 2);
            await target.acquire('token');

            const first = target.info();
            const second = target.info();

            assert.strictEqual(first['Idle Size'], 2);
            assert.strictEqual(first['Current Active'], 1);
            assert.strictEqual(first['Pooled Connection'], 1);
            assert.strictEqual(first['Peak Connections'], 2);
            assert.strictEqual(second['Peak Connections'], 0);
        })

        it('should create a standalone client from one connection detail', () => {
            const instanceInjection = sinon.stub().returns('redis-client');
            const redisClass = function RedisClass() { } as any;
            const clusterClass = function ClusterClass() { } as any;

            const result = IORedisClientPool.IORedisClientClusterFactory(
                ['redis://localhost'], redisClass, clusterClass, () => ({}), instanceInjection
            );

            assert.strictEqual(result, 'redis-client');
            sinon.assert.calledOnceWithExactly(instanceInjection, redisClass, ['redis://localhost']);
        })

        it('should create a cluster client for multiple connection details', () => {
            const instanceInjection = sinon.stub().returns('cluster-client');
            const redisClass = function RedisClass() { } as any;
            const clusterClass = function ClusterClass() { } as any;
            const parseURL = sinon.stub().returns({ password: 'secret' });

            const result = IORedisClientPool.IORedisClientClusterFactory(
                ['rediss://one', 'rediss://two'], redisClass, clusterClass, parseURL, instanceInjection
            );

            assert.strictEqual(result, 'cluster-client');
            sinon.assert.calledOnceWithExactly(parseURL, 'rediss://one');
            sinon.assert.calledOnce(instanceInjection);
            assert.strictEqual(instanceInjection.firstCall.args[0], clusterClass);
            assert.deepStrictEqual(instanceInjection.firstCall.args[1][0], ['rediss://one', 'rediss://two']);
            assert.deepStrictEqual(instanceInjection.firstCall.args[1][1].redisOptions.tls, {});
        })

        it('should reject empty connection details', () => {
            assert.throws(
                () => IORedisClientPool.IORedisClientClusterFactory([], function RedisClass() { } as any, function ClusterClass() { } as any, () => ({})),
                /cannot be empty/
            );
        })
    })

    // describe('info', () => {
    //     it('should return radis connection details with default idle pool size', async () => {
    //         const redisStub = sinon.stub().returns({ call: sinon.stub() });
    //         const target = new IORedisClientPool(redisStub);
    //         assert.strictEqual(redisStub.callCount, 6);
    //         const result = target.info();
    //         const actualProperties = Object.keys(result).sort();
    //         const expectedProperties = ["Idle Size", "Current Active", "Pooled Connection", "Peak Connections"].sort();
    //         assert.deepStrictEqual(actualProperties, expectedProperties);
    //         assert.strictEqual(result['Idle Size'], 6);
    //         assert.strictEqual(result['Current Active'], 0);
    //         assert.strictEqual(result['Pooled Connection'], 6);
    //         assert.strictEqual(result['Peak Connections'], 6);
    //     })

    //     it('should return radis current active connection size as one when active redis client set in acquire method', async () => {
    //         const redisStub = sinon.stub().returns({ call: sinon.stub() });
    //         const poolSize = 5, token = Math.random().toString();
    //         const target = new IORedisClientPool(redisStub, poolSize);
    //         assert.strictEqual(redisStub.callCount, poolSize);
    //         await target.acquire(token);
    //         const result = target.info();
    //         assert.strictEqual(result['Current Active'], 1);
    //     })

    //     it('should return radis current active connection size as zero when idle pool size set to zero', async () => {
    //         const redisStub = sinon.stub().returns({ call: sinon.stub() });
    //         const poolSize = 0;
    //         const target = new IORedisClientPool(redisStub, poolSize);
    //         assert.strictEqual(redisStub.callCount, poolSize);
    //         const result = target.info();
    //         assert.strictEqual(result['Current Active'], 0);
    //     })

    //     it('should return radis current active connection size as zero when active redis client set and call release method', async () => {
    //         const redisStub = sinon.stub().returns({ call: sinon.stub() });
    //         const poolSize = 5, token = Math.random().toString();
    //         const target = new IORedisClientPool(redisStub, poolSize);
    //         assert.strictEqual(redisStub.callCount, 5);
    //         await target.acquire(token);
    //         await target.release(token);
    //         const result = target.info();
    //         assert.strictEqual(result['Current Active'], 0);
    //     })

    //     it('should return radis current active connection size as zero when active redis client set and call destroy method', async () => {
    //         const redisStub = sinon.stub().returns({ call: sinon.stub() });
    //         const poolSize = 5, token = Math.random().toString();
    //         const target = new IORedisClientPool(redisStub, poolSize);
    //         assert.strictEqual(redisStub.callCount, 5);
    //         await target.acquire(token);
    //         await target.destroy();
    //         const result = target.info();
    //         assert.strictEqual(result['Current Active'], 0);
    //         assert.strictEqual(result['Pooled Connection'], 0);
    //     })
    // })

    // describe('destroy', () => {
    //     it('should get call shutdown method when destroy method called', async () => {
    //         const redisStub = sinon.stub().returns({ quit: sinon.stub().resolves(), disconnect: sinon.stub() });
    //         const poolSize = 5;
    //         const target = new IORedisClientPool(redisStub, poolSize);
    //         assert.strictEqual(redisStub.callCount, 5);
    //         const shutdownSpy = sinon.spy(target, "shutdown");
    //         await target.destroy();
    //         sinon.assert.calledOnce(shutdownSpy);
    //     })
    // })

    // describe('shutdown', () => {
    //     it('should called redis connection quit and disconnect method when active redis and pool connections set', async () => {
    //         const redisStub = sinon.stub().returns({ quit: sinon.stub().resolves(), disconnect: sinon.stub() });
    //         const poolSize = 5, token = Math.random().toString();
    //         const target = new IORedisClientPool(redisStub, poolSize);
    //         assert.strictEqual(redisStub.callCount, poolSize);
    //         await target.acquire(token);
    //         await target.shutdown();
    //         const releasedClientStub = redisStub.returnValues[redisStub.returnValues.length - 1];
    //         assert.strictEqual(releasedClientStub.quit.callCount, poolSize);
    //         assert.strictEqual(releasedClientStub.disconnect.callCount, poolSize);
    //     })

    //     it('should not called redis connection when no active redis and pool connections available', async () => {
    //         const redisStub = sinon.stub().returns({ quit: sinon.stub().resolves(), disconnect: sinon.stub() });
    //         const poolSize = 0;
    //         const target = new IORedisClientPool(redisStub, poolSize);
    //         assert.strictEqual(redisStub.callCount, poolSize);
    //         await target.shutdown();
    //         sinon.assert.notCalled(redisStub);
    //     })
    // })

    describe('calling script', () => {
        it('should define a cached script separately on each client and reuse both definitions', async () => {
            const contents = 'return ARGV[1]';
            const command = crypto.createHash('md5').update(contents).digest('hex');
            const readFile = sinon.stub(fs.promises, 'readFile').resolves(contents);
            const target = new IORedisClientPool(redisFactory, 0);
            await target.acquire('first');
            await target.acquire('second');
            const [first, second] = redisFactory.returnValues;
            for (const client of [first, second]) {
                client.defineCommand.callsFake((name: string) => {
                    client[name] = sinon.stub().resolves(client.objectId);
                });
            }

            for (const token of ['first', 'second', 'first', 'second']) {
                const client = token === 'first' ? first : second;
                assert.strictEqual(await target.script(token, 'shared.lua', [], ['value']), client.objectId);
            }

            sinon.assert.calledTwice(readFile);
            for (const client of [first, second]) {
                sinon.assert.calledOnceWithExactly(client.defineCommand, command, { lua: contents });
                sinon.assert.calledTwice(client[command]);
                sinon.assert.alwaysCalledWithExactly(client[command], 0, [], ['value']);
            }
        })

        it('should propagate file read failures without caching a failed registration', async () => {
            const error = new Error('file unavailable');
            const readFile = sinon.stub(fs.promises, 'readFile').rejects(error);
            const target = new IORedisClientPool(redisFactory, 1);
            await target.acquire('token');
            const client = redisFactory.returnValues[0];
            await assert.rejects(target.script('token', 'missing.lua', [], []), error);
            sinon.assert.notCalled(client.defineCommand);

            const contents = 'return 1';
            const command = crypto.createHash('md5').update(contents).digest('hex');
            readFile.resolves(contents);
            client.defineCommand.callsFake((name: string) => {
                client[name] = sinon.stub().resolves(1);
            });
            assert.strictEqual(await target.script('token', 'missing.lua', [], []), 1);
            sinon.assert.calledTwice(readFile);
            sinon.assert.calledOnceWithExactly(client.defineCommand, command, { lua: contents });
        })

        it('should propagate script execution failures while retaining a successful registration', async () => {
            const contents = 'return ARGV[1]';
            const command = crypto.createHash('md5').update(contents).digest('hex');
            const readFile = sinon.stub(fs.promises, 'readFile').resolves(contents);
            const error = new Error('script failed');
            const target = new IORedisClientPool(redisFactory, 1);
            await target.acquire('token');
            const client = redisFactory.returnValues[0];
            const execute = sinon.stub().rejects(error);
            client.defineCommand.callsFake((name: string) => { client[name] = execute; });

            await assert.rejects(target.script('token', 'script.lua', ['key'], ['value']), error);
            execute.resolves('value');
            assert.strictEqual(await target.script('token', 'script.lua', ['key'], ['value']), 'value');
            sinon.assert.calledOnce(readFile);
            sinon.assert.calledOnce(client.defineCommand);
            sinon.assert.alwaysCalledWithExactly(client[command], 1, ['key'], ['value']);
        })

        it('should create script on redis client and invoke it when its not registered, with passed parameters', async () => {
            const command = 'some_command_name', scriptText = 'mock lua script', scriptFileAbsolutePath = 'filename.lua', poolSize = 1, token = Math.random().toString(), scriptKeys = ["a", "b", "c"], scriptValues = [1, 2, 3, 5];
            const readFileStub = sinon.stub(fs.promises, 'readFile').resolves(scriptText);
            const digestStub = { "digest": sinon.stub().returns(command) };
            const updateStub = { "update": sinon.stub().returns(digestStub) };
            const createHashStub = sinon.stub(crypto, "createHash").returns(updateStub as any);
            const target = new IORedisClientPool(redisFactory, poolSize, fs, crypto);
            redisFactory.returnValues[0][command] = sinon.stub();//Since this is a dynamic command created by ioredis setup it here.

            await target.acquire(token);
            await target.script(token, scriptFileAbsolutePath, scriptKeys, scriptValues);

            sinon.assert.calledOnceWithExactly(readFileStub, scriptFileAbsolutePath, { encoding: "utf-8" });
            sinon.assert.calledOnceWithExactly(createHashStub, "md5");
            sinon.assert.calledOnceWithExactly(updateStub.update, scriptText);
            sinon.assert.calledOnceWithExactly(digestStub.digest, "hex");
            sinon.assert.calledOnceWithExactly(redisFactory.returnValues[0].defineCommand, command, { lua: scriptText });
            sinon.assert.calledOnceWithExactly(redisFactory.returnValues[0][command], scriptKeys.length, scriptKeys, scriptValues);
        })

        it('should not re-define command when command is previously register', async () => {
            const command = 'some_command_name', scriptText = 'mock lua script', scriptFileAbsolutePath = 'filename.lua', poolSize = 1, token = Math.random().toString(), scriptKeys = ["a", "b", "c"], scriptValues = [1, 2, 3, 5];
            const readFileStub = sinon.stub(fs.promises, 'readFile').resolves(scriptText);
            const digestStub = { "digest": sinon.stub().returns(command) };
            const updateStub = { "update": sinon.stub().returns(digestStub) };
            const createHashStub = sinon.stub(crypto, "createHash").returns(updateStub as any);
            const target = new IORedisClientPool(redisFactory, poolSize, fs, crypto);
            redisFactory.returnValues[0][command] = sinon.stub();//Since this is a dynamic command created by ioredis setup it here.

            await target.acquire(token);
            await target.script(token, scriptFileAbsolutePath, scriptKeys, scriptValues);
            await target.script(token, scriptFileAbsolutePath, scriptKeys, scriptValues);

            sinon.assert.calledOnceWithExactly(readFileStub, scriptFileAbsolutePath, { encoding: "utf-8" });
            sinon.assert.calledOnceWithExactly(createHashStub, "md5");
            sinon.assert.calledOnceWithExactly(updateStub.update, scriptText);
            sinon.assert.calledOnceWithExactly(digestStub.digest, "hex");
            sinon.assert.calledOnceWithExactly(redisFactory.returnValues[0].defineCommand, command, { lua: scriptText });
            sinon.assert.calledTwice(redisFactory.returnValues[0][command]);
            sinon.assert.calledWithExactly(redisFactory.returnValues[0][command], scriptKeys.length, scriptKeys, scriptValues);
        })

        it('should throw error when no token is acquired before calling', async () => {
            const error = new Error("Please acquire a client with proper token");
            const command = 'some_command_name', scriptText = 'mock lua script', scriptFileAbsolutePath = 'filename.lua', poolSize = 1, token = Math.random().toString(), scriptKeys = ["a", "b", "c"], scriptValues = [1, 2, 3, 5];
            const readFileStub = sinon.stub(fs.promises, 'readFile').resolves(scriptText);
            const digestStub = { "digest": sinon.stub().returns(command) };
            const updateStub = { "update": sinon.stub().returns(digestStub) };
            const createHashStub = sinon.stub(crypto, "createHash").returns(updateStub as any);
            const target = new IORedisClientPool(redisFactory, poolSize, fs, crypto);
            redisFactory.returnValues[0][command] = sinon.stub();//Since this is a dynamic command created by ioredis setup it here.

            await assert.rejects(target.script(token, scriptFileAbsolutePath, scriptKeys, scriptValues), error);

            sinon.assert.notCalled(readFileStub);
            sinon.assert.notCalled(createHashStub);
            sinon.assert.notCalled(updateStub.update);
            sinon.assert.notCalled(digestStub.digest);
            sinon.assert.notCalled(redisFactory.returnValues[0].defineCommand);
            sinon.assert.notCalled(redisFactory.returnValues[0][command]);
        })

    })

    // describe('RedisClientClusterFactory', () => {
    //     it('should throw error when no connection details are pass in param', () => {
    //         const error = new Error("Inncorrect or Invalid Connection details, cannot be empty");
    //         const connectionDetails = new Array<string>();
    //         assert.rejects(async () => { IORedisClientPool.IORedisClientClusterFactory(connectionDetails) }, error);
    //     })

    //     it('should invoke redis connection when only one connection details pass in param', () => {
    //         const connectionDetails = ['redis://127.0.0.1:6381'];
    //         const redisStub = sinon.stub();
    //         IORedisClientPool.IORedisClientClusterFactory(connectionDetails, redisStub);
    //         sinon.assert.calledOnceWithExactly(redisStub, sinon.match.any, connectionDetails);
    //     })

    //     it('should invoke redis cluster connection when mulitple connection details pass in param', () => {
    //         const connectionDetails = ['redis://127.0.0.1:6381', 'redis://127.0.0.1:6382'];
    //         const clusterStub = sinon.stub();
    //         IORedisClientPool.IORedisClientClusterFactory(connectionDetails, clusterStub);
    //         sinon.assert.calledOnceWithExactly(clusterStub, sinon.match.any, [connectionDetails, sinon.match.any]);
    //     })

    //     it('should invoke redis cluster connection when duplicate connection details pass in param', () => {
    //         const connectionDetails = ['redis://127.0.0.1:6381', 'redis://127.0.0.1:6381'];
    //         const clusterStub = sinon.stub();
    //         IORedisClientPool.IORedisClientClusterFactory(connectionDetails, clusterStub);
    //         sinon.assert.calledOnceWithExactly(clusterStub, sinon.match.any, [['redis://127.0.0.1:6381'], sinon.match.any]);
    //     })
    // })


});
