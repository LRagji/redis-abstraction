import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import sinon from 'sinon';
import { IORedisClientPool, RedisClientPool, IRedisClientPool, ISubscriptionHandlers } from '../source/index';

class Client extends EventEmitter {
    isOpen = true;
    isReady = true;
    connect = sinon.stub().resolves();
    close = sinon.stub().callsFake(async () => { this.emit('end'); });
    quit = sinon.stub().resolves();
    destroy = sinon.stub().callsFake(() => { this.emit('end'); });
    disconnect = sinon.stub().callsFake(() => { this.emit('end'); });
    subscribe = sinon.stub().resolves();
    unsubscribe = sinon.stub().resolves();
    sendCommand = sinon.stub().resolves('PONG');
    call = sinon.stub().resolves('PONG');
    multi = sinon.stub();
    pipeline = sinon.stub();
}

function nextTurn(): Promise<void> {
    return new Promise(resolve => setImmediate(resolve));
}

for (const backend of ['node-redis', 'ioredis'] as const) {
    describe(`${backend} Pub/Sub`, () => {
        let clients: Client[];
        let pools: IRedisClientPool[];
        let handlers: ISubscriptionHandlers;
        let messages: sinon.SinonSpy;
        let errors: sinon.SinonSpy;

        function createPool(size = 1): IRedisClientPool {
            const factory = sinon.stub().callsFake(() => {
                const client = new Client();
                clients.push(client);
                return client;
            });
            const pool = backend === 'node-redis'
                ? new RedisClientPool(factory, size)
                : new IORedisClientPool(factory, size);
            pools.push(pool);
            return pool;
        }

        function deliver(client: Client, channel: string, message: string): void {
            if (backend === 'node-redis') {
                client.subscribe.firstCall.args[1](message, channel);
            }
            else {
                client.emit('message', channel, message);
            }
        }

        function assertDiscarded(client: Client): void {
            assert.equal(backend === 'node-redis' ? client.destroy.calledOnce : client.disconnect.calledOnce, true);
            assert.equal(client.close.called, false);
            assert.equal(client.quit.called, false);
        }

        beforeEach(() => {
            clients = [];
            pools = [];
            messages = sinon.spy();
            errors = sinon.spy();
            handlers = { onMessage: messages, onError: errors };
        });

        afterEach(async () => {
            for (const pool of pools) {
                await pool.shutdown();
            }
            sinon.restore();
        });

        test('subscribes all unique channels, normalizes delivery and reuses a clean connection', async () => {
            const pool = createPool();
            const client = clients[0];
            const externalErrorListener = sinon.spy();
            const externalMessageListener = sinon.spy();
            client.on('error', externalErrorListener);
            client.on('message', externalMessageListener);

            await pool.subscribe('subscriber', ['one', 'two', 'one'], handlers);
            assert.equal(client.subscribe.calledOnce, true);
            if (backend === 'node-redis') {
                assert.deepEqual(client.subscribe.firstCall.args[0], ['one', 'two']);
                assert.equal(client.subscribe.firstCall.args[2], false);
            }
            else {
                assert.deepEqual(client.subscribe.firstCall.args, ['one', 'two']);
            }
            deliver(client, 'one', 'first');
            deliver(client, 'two', 'second');
            deliver(client, 'unowned', 'ignored');
            assert.deepEqual(messages.args, [['first', 'one'], ['second', 'two']]);

            await pool.unsubscribe('subscriber');
            assert.equal(client.unsubscribe.calledOnce, true);
            assert.deepEqual(client.unsubscribe.firstCall.args, backend === 'node-redis'
                ? [['one', 'two'], client.subscribe.firstCall.args[1], false]
                : ['one', 'two']);
            assert.deepEqual(client.listeners('error'), [externalErrorListener]);
            assert.deepEqual(client.listeners('message'), [externalMessageListener]);
            assert.equal(client.listenerCount('end'), 0);
            deliver(client, 'one', 'late');
            assert.equal(messages.callCount, 2);
            await pool.acquire('replacement');
            assert.equal(await pool.run('replacement', ['PING']), 'PONG');
            assert.equal(clients.length, 1);
            assert.equal(errors.called, false);
        });

        test('shares concurrent identical subscriptions and rejects conflicting ownership', async () => {
            const pool = createPool();
            await Promise.all([
                pool.subscribe('subscriber', ['one', 'two'], handlers),
                pool.subscribe('subscriber', ['two', 'one', 'one'], { ...handlers })
            ]);
            assert.equal(clients[0].subscribe.calledOnce, true);
            await assert.rejects(pool.subscribe('subscriber', ['different'], handlers), /different subscription/);
            await assert.rejects(pool.subscribe('subscriber', ['one', 'two'], {
                onMessage: sinon.spy(), onError: errors
            }), /different subscription/);
            deliver(clients[0], 'one', 'still subscribed');
            assert.equal(messages.calledOnce, true);
        });

        test('reserves the token immediately and waits for subscribe acknowledgement before unsubscribe', async () => {
            const pool = createPool();
            let acknowledge!: () => void;
            clients[0].subscribe.returns(new Promise<void>(resolve => { acknowledge = resolve; }));
            const subscribed = pool.subscribe('subscriber', ['one'], handlers);
            const unsubscribed = pool.unsubscribe('subscriber');
            const released = pool.release('subscriber');
            try {
                await assert.rejects(pool.acquire('subscriber'), /reserved for Pub\/Sub/);
                await assert.rejects(pool.run('subscriber', ['PING']), /reserved for Pub\/Sub/);
                await assert.rejects(pool.subscribe('subscriber', ['one'], handlers), /being unsubscribed/);
                await nextTurn();
                assert.equal(clients[0].subscribe.calledOnce, true);
                assert.equal(clients[0].unsubscribe.called, false);
            }
            finally {
                acknowledge();
                await Promise.all([subscribed, unsubscribed, released]);
            }
            assert.equal(clients[0].unsubscribe.calledOnce, true);
            await pool.acquire('replacement');
            assert.equal(clients.length, 1);
        });

        test('does not steal normally acquired tokens or unsubscribe unrelated work', async () => {
            const pool = createPool();
            await pool.acquire('ordinary');
            await assert.rejects(pool.subscribe('ordinary', ['one'], handlers), /already acquired/);
            await pool.unsubscribe('ordinary');
            await pool.unsubscribe('unknown');
            assert.equal(await pool.run('ordinary', ['PING']), 'PONG');
            assert.equal(clients[0].subscribe.called, false);
            assert.equal(clients[0].unsubscribe.called, false);
        });

        test('does not steal a token while its normal acquisition is still connecting', async () => {
            const pool = createPool();
            let connected!: () => void;
            clients[0].isOpen = false;
            clients[0].isReady = false;
            clients[0].connect.returns(new Promise<void>(resolve => { connected = resolve; }));
            const acquisition = pool.acquire('ordinary');
            try {
                await assert.rejects(pool.subscribe('ordinary', ['one'], handlers), /already acquired/);
                assert.equal(clients[0].subscribe.called, false);
            }
            finally {
                connected();
                await acquisition;
            }
            assert.equal(await pool.run('ordinary', ['PING']), 'PONG');
            assert.equal(clients.length, 1);
        });

        test('blocks regular commands on subscriber tokens and all raw subscription mutators', async () => {
            const pool = createPool();
            await pool.subscribe('subscriber', ['one'], handlers);
            await assert.rejects(pool.run('subscriber', ['PING']), /reserved for Pub\/Sub/);
            await assert.rejects(pool.pipeline('subscriber', [['PING']], false), /reserved for Pub\/Sub/);
            await assert.rejects(async () => pool.script('subscriber', 'unused.lua', [], []), /reserved for Pub\/Sub/);
            await pool.acquire('publisher');
            for (const command of ['subscribe', 'UNSUBSCRIBE', 'PSUBSCRIBE', 'punsubscribe', 'SSUBSCRIBE', 'sunsubscribe']) {
                await assert.rejects(pool.run('publisher', [command, 'one']), /Use subscribe\(\)/);
                for (const transaction of [false, true]) {
                    await assert.rejects(pool.pipeline('publisher', [['PING'], [command, 'one']], transaction), /Use subscribe\(\)/);
                }
            }
            await assert.rejects(pool.run('publisher', [Buffer.from('SUBSCRIBE'), 'one']), /Use subscribe\(\)/);
            assert.equal(clients.some(client => client.multi.called || client.pipeline.called), false);
            assert.equal(await pool.run('publisher', ['PING']), 'PONG');
        });

        test('validates inputs before acquiring a connection, including sparse arrays', async () => {
            const pool = createPool(0);
            await assert.rejects(pool.subscribe('', ['one'], handlers), /token must be/);
            await assert.rejects(pool.subscribe('subscriber', [], handlers), /channels must be/);
            await assert.rejects(pool.subscribe('subscriber', new Array<string>(1), handlers), /channels must be/);
            await assert.rejects(Reflect.apply(pool.subscribe, pool, ['subscriber', [42], handlers]), /channels must be/);
            await assert.rejects(Reflect.apply(pool.subscribe, pool, ['subscriber', ['one'], {}]), /handlers must provide/);
            assert.equal(clients.length, 0);
        });

        test('discards partially subscribed clients on failure and permits a fresh retry', async () => {
            const pool = createPool();
            const failure = new Error('subscribe failed');
            const client = clients[0];
            client.subscribe.rejects(failure);
            const results = await Promise.allSettled([
                pool.subscribe('subscriber', ['one', 'two'], handlers),
                pool.subscribe('subscriber', ['two', 'one'], handlers),
                pool.unsubscribe('subscriber')
            ]);
            for (const result of results) {
                assert.equal(result.status, 'rejected');
                if (result.status === 'rejected') {
                    assert.equal(result.reason, failure);
                }
            }
            assert.equal(client.subscribe.calledOnce, true);
            assertDiscarded(client);
            assert.equal(client.listenerCount('message'), 0);
            assert.equal(client.listenerCount('error'), 0);
            assert.equal(client.listenerCount('end'), 0);
            await pool.subscribe('subscriber', ['one'], handlers);
            assert.equal(clients.length, 2);
            deliver(clients[1], 'one', 'retry');
            assert.equal(messages.calledOnceWithExactly('retry', 'one'), true);
        });

        test('discards uncertain clients when unsubscribe fails, rather than returning them to idle', async () => {
            const pool = createPool();
            await pool.subscribe('subscriber', ['one'], handlers);
            const failure = new Error('unsubscribe failed');
            clients[0].unsubscribe.rejects(failure);
            await assert.rejects(pool.release('subscriber'), error => error === failure);
            assertDiscarded(clients[0]);
            await pool.acquire('replacement');
            assert.equal(clients.length, 2);
            assert.equal(await pool.run('replacement', ['PING']), 'PONG');
        });

        test('preserves operation and cleanup failures together', async () => {
            const pool = createPool();
            const operationFailure = new Error('subscribe failed');
            const cleanupFailure = new Error('discard failed');
            clients[0].subscribe.rejects(operationFailure);
            if (backend === 'node-redis') {
                clients[0].destroy.throws(cleanupFailure);
            }
            else {
                clients[0].disconnect.throws(cleanupFailure);
            }
            await assert.rejects(pool.subscribe('subscriber', ['one'], handlers), error => {
                assert.ok(error instanceof AggregateError);
                assert.equal(error.errors[0], operationFailure);
                assert.ok(error.errors[1] instanceof AggregateError);
                assert.deepEqual(error.errors[1].errors, [cleanupFailure]);
                return true;
            });
            await pool.acquire('replacement');
            assert.equal(clients.length, 2);
        });

        test('reports runtime and sync/async message-handler failures without losing the subscription', async () => {
            const pool = createPool();
            const syncFailure = new Error('sync handler');
            const asyncFailure = new Error('async handler');
            const runtimeFailure = new Error('connection error');
            let calls = 0;
            await pool.subscribe('subscriber', ['one'], {
                onMessage: () => {
                    if (calls++ === 0) { throw syncFailure; }
                    return Promise.reject(asyncFailure);
                },
                onError: errors
            });
            deliver(clients[0], 'one', 'sync');
            deliver(clients[0], 'one', 'async');
            await nextTurn();
            clients[0].emit('error', runtimeFailure);
            assert.deepEqual(errors.args, [[syncFailure], [asyncFailure], [runtimeFailure]]);
            assert.equal(clients[0].unsubscribe.called, false);
            await pool.unsubscribe('subscriber');
        });

        test('discards permanently ended subscriptions and reports the loss', async () => {
            const pool = createPool();
            await pool.subscribe('subscriber', ['one'], handlers);
            clients[0].emit('end');
            await nextTurn();
            assert.equal(errors.calledOnce, true);
            assert.match(errors.firstCall.args[0].message, /connection ended/);
            assertDiscarded(clients[0]);
            deliver(clients[0], 'one', 'late');
            assert.equal(messages.called, false);
            await pool.acquire('replacement');
            assert.equal(clients.length, 2);
        });

        test('release unsubscribes and zero-idle pools close acknowledged subscribers', async () => {
            const pool = createPool(0);
            await pool.subscribe('subscriber', ['one'], handlers);
            await pool.release('subscriber');
            assert.equal(clients[0].unsubscribe.calledOnce, true);
            assert.equal(backend === 'node-redis' ? clients[0].close.calledOnce : clients[0].quit.calledOnce, true);
            await pool.acquire('replacement');
            assert.equal(clients.length, 2);
        });

        test('forces disposal when closing an overflow subscriber fails and preserves cleanup errors', async () => {
            for (const discardFails of [false, true]) {
                const pool = createPool(0);
                await pool.subscribe('subscriber', ['one'], handlers);
                const client = clients[clients.length - 1];
                const closeFailure = new Error('close failed');
                const discardFailure = new Error('discard failed');
                if (backend === 'node-redis') {
                    client.close.rejects(closeFailure);
                    if (discardFails) { client.destroy.throws(discardFailure); }
                }
                else {
                    client.quit.rejects(closeFailure);
                    if (discardFails) { client.disconnect.throws(discardFailure); }
                }
                await assert.rejects(pool.unsubscribe('subscriber'), error => {
                    assert.ok(error instanceof AggregateError);
                    assert.deepEqual(error.errors, discardFails ? [closeFailure, discardFailure] : [closeFailure]);
                    return true;
                });
                assert.equal(backend === 'node-redis' ? client.destroy.calledOnce : client.disconnect.calledOnce, true);
                const previousCount = clients.length;
                await pool.acquire('replacement');
                assert.equal(clients.length, previousCount + 1);
                assert.equal(client.listenerCount('error'), 0);
                assert.equal(errors.called, false);
            }
        });

        test('shutdown drains pending subscriptions, removes listeners and rejects new acquisitions', async () => {
            const pool = createPool();
            let acknowledge!: () => void;
            clients[0].subscribe.returns(new Promise<void>(resolve => { acknowledge = resolve; }));
            const subscribed = pool.subscribe('subscriber', ['one'], handlers);
            const shutdown = pool[Symbol.asyncDispose]();
            try {
                await assert.rejects(pool.subscribe('new', ['one'], handlers), /shutting down/);
                await assert.rejects(pool.acquire('new'), /shutting down/);
                await nextTurn();
                assert.equal(clients[0].unsubscribe.called, false);
            }
            finally {
                acknowledge();
                await Promise.all([subscribed, shutdown]);
            }
            assert.equal(clients[0].unsubscribe.calledOnce, true);
            assert.equal(clients[0].listenerCount('error'), 0);
            assert.equal(clients[0].listenerCount('end'), 0);
            assert.equal(errors.called, false);
        });

        test('shutdown still cleans other subscribers if one fails', async () => {
            const pool = createPool(2);
            await pool.subscribe('first', ['one'], handlers);
            await pool.subscribe('second', ['two'], handlers);
            const failure = new Error('unsubscribe failed');
            clients[1].unsubscribe.rejects(failure);
            await assert.rejects(pool.shutdown(), error => {
                assert.ok(error instanceof AggregateError);
                assert.deepEqual(error.errors, [failure]);
                return true;
            });
            assertDiscarded(clients[1]);
            assert.equal(clients[0].unsubscribe.calledOnce, true);
            assert.equal(backend === 'node-redis' ? clients[0].close.calledOnce : clients[0].quit.calledOnce, true);
            assert.equal(clients.every(client => client.listenerCount('error') === 0), true);
        });
    });
}
