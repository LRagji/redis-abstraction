import { createClient } from 'redis';
import Redis from 'ioredis';
import { RedisClientPool, IORedisClientPool } from '../dist/index.js';

const backend = process.argv[2] ?? 'redis';
const url = process.env.REDIS_URL ?? 'redis://localhost:6379';

function createConnection() {
    const client = backend === 'redis' ? createClient({ url }) : new Redis(url);
    client.on('error', error => console.error('Redis connection error:', error));
    return client;
}

if (backend !== 'redis' && backend !== 'ioredis') {
    throw new Error('Choose a backend: redis or ioredis');
}

const pool = backend === 'redis'
    ? new RedisClientPool(createConnection, 2)
    : new IORedisClientPool(createConnection, 2);

function abortablePromise(promise, signal) {
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason);

        Promise.resolve(promise).then(
            value => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            error => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            }
        );

        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
    });
}

async function main() {
    const subscriberToken = pool.generateUniqueToken('subscriber');
    const publisherToken = pool.generateUniqueToken('publisher');
    const channel = pool.generateUniqueToken('notifications');
    let messageReceivedResolveHandle;
    const messageReceivedPromise = new Promise(resolve => { messageReceivedResolveHandle = resolve; });

    try {
        await pool.initialize();
        await pool.subscribe(subscriberToken, [channel], {
            onMessage: (message, receivedChannel) => {
                console.log(`Received on ${receivedChannel}: ${message}`);
                messageReceivedResolveHandle();
            },
            onError: error => console.error('Subscription error:', error)
        });

        try {
            await pool.acquire(publisherToken);
            await pool.run(publisherToken, ['PUBLISH', channel, `Hello from ${backend}`]);
        }
        finally {
            await pool.release(publisherToken);
        }
        await abortablePromise(messageReceivedPromise, AbortSignal.timeout(10_000));
    }
    finally {
        try {
            await pool.unsubscribe(subscriberToken);
        }
        finally {
            await pool.shutdown();
        }
    }
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
