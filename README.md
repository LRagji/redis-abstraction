# redis-abstraction
A Redis client pool with abstraction to different Redis libraries.

TThis package helps to create redis connections in a connection pool fashion, ideally redis is single threaded so multiple connection or a connection pool for simple commands may not make sense, but there are some conditions in which connection pool makes sense like blocking commands, pub-sub commands etc apart form these cases there are also some fringe cases where if you have a simple command with a lot of data to be serialized on wire/network here multiple connections make sense as redis execution is single threaded but its I/O stack is multi so another command which has relatively small data to be serialized on wire gets stuck behind this big network transfer command ahead of it, It can take advantage of another connection where there is not que before-hand and get executed first in such a case connection pools make sense. This package also supports cluster mode connections.

Working of this package is simple it exposes an interface [i-redis-client-pool](https://github.com/LRagji/redis-abstraction/blob/main/source/i-redis-client-pool.ts) which has following methods 
1. `acquire(token: string): Promise<void>` : Responsible to acquire a connection to redis server in-reference to the unique token provided.
2. `run(token: string, commandArgs: Array<string | Buffer>, options?: IRunOptions): Promise<any>` : Runs a command using the acquired connection. Set `returnBuffers: true` to receive bulk string replies as `Buffer` values (node-redis only); the default is UTF-8 strings.
3. `release(token: string): Promise<void>` : Responsible to release the acquired connection back into connection pool in-reference to the unique token acquired before.

There are some more supporting methods as given below:
* `generateUniqueToken(prefix: string): string;` : Generates a unique token for a given prefix, this can be then used to acquire and release connections from pool.
* `pipeline(token: string, commands: Array<Array<string | Buffer>>, transaction: boolean): Promise<any>` : Executes commands together, either in a transaction or as a pipeline.
* `script(token: string, filename: string, keys: string[], args: string[]): Promise<any>` : Registers and executes a lua script.
* `subscribe(channel, listener)` and `unsubscribe(channel)` : The node-redis implementation shares one dedicated subscriber connection across its subscriptions. Messages are delivered as UTF-8 strings; unsubscribe removes every listener for that channel. ioredis currently reports these methods as unimplemented.

The package has no runtime dependency on either client library. Supply a compatible client factory for the implementation you use.

## Getting Started

1. Install using `npm -i redis-abstraction`
2. Require in your project. `const { IORedisClientPool } = require('redis-abstraction');` or `import { IORedisClientPool } from 'redis-abstraction';`
3. Run redis on local docker if required. `docker run --name streamz -p 6379:6379 -itd --rm redis:latest`
4. All done, Start using it!!.

## Examples/Code snippets

1. Please find example code in [examples](https://github.com/LRagji/redis-abstraction/blob/main/examples) folder
2. Please find example code usage in  [unit tests](https://github.com/LRagji/redis-abstraction/blob/main/tests/specs-ioredis-client-pool.ts)


### Non Cluster Initialization

```javascript
//Function which can decompose the connection string into different components like hostname,password etc.
function parseRedisConnectionString(connectionString) {
    //Used to parse the connection string and return components of the same 
    //Refer:ioredis/built/utils/index.js parseURL function for more details
    //This is just a mock implementation, you can enhance it as per your needs.
    return {
        password: ""
    };
}
//Define the redis connection string
const singleNodeRedisConnectionString = 'rediss://redis.my-service.com';
//Create a injector function for creating redis connection instance.
const connectionInjector = () => IORedisClientPool.IORedisClientClusterFactory([singleNodeRedisConnectionString], Redis, Cluster, parseRedisConnectionString);
//Initialize the pool
const pool = new IORedisClientPool(connectionInjector);

//Pass it around in the application.
main(pool)
    .finally(async () => {
        //Remember to call shutdown which closes all connections in pool, else node.js process will not exit.
        await pool.shutdown()
    })
```
### Clustered Initialization

```javascript
//Define the redis connection string
const clusteredRedisConnectionStringPrimary = 'rediss://redis.my-service.com';
const clusteredRedisConnectionStringSecondary = 'rediss://redis.my-service.com' || clusteredRedisConnectionStringPrimary; //Secondary is optional if not present pass in primary connection.
//Create a injector function for creating redis connection instance.
//Passing more than one connection string indicates its a cluster setup.
const connectionInjector = () => IORedisClientPool.IORedisClientClusterFactory([clusteredRedisConnectionStringPrimary,clusteredRedisConnectionStringSecondary], Redis, Cluster, parseRedisConnectionString);
//Initialize the pool
const pool = new IORedisClientPool(connectionInjector);

//Pass it around in the application.
main(pool)
    .finally(async () => {
        //Remember to call shutdown which closes all connections in pool, else node.js process will not exit.
        await pool.shutdown()
    })
```

## Usage

```javascript
    //Generates a unique token
    const token = pool.generateUniqueToken('Test');
    try {
        //Acquire idle connection from the pool or create a fresh one if entire pool connections are busy
        await pool.acquire(token);
        //Execute the command on the acquired connection
        await pool.run(token, ['set', 'key', 'value']);
    }
    finally {
        //Release of connection is important as it makes it available for others to acquire.
        await pool.release(token);
    }
```

For node-redis, request a binary bulk-string reply with:

```typescript
const value = await pool.run(token, ['get', 'key'], { returnBuffers: true });
```

The node-redis pool also supports channel subscriptions on its shared subscriber connection:

```typescript
await pool.subscribe('updates', (message, channel) => {
    console.log(channel, message);
});
await pool.unsubscribe('updates');
```

The node-redis subscription connection is created lazily on the first `subscribe()` call. Concurrent calls share the same connection attempt, and each listener is registered after it connects. Subscribing to the same channel again adds another listener. If connection setup fails, the client is destroyed when possible and a later call can retry.

`unsubscribe(channel)` removes every listener for that channel, but keeps the shared subscriber connection open. Calling it before the first subscription is a no-op. `shutdown()` closes the subscriber alongside pooled and active clients. The pool also supports `await using` through `Symbol.asyncDispose`, which calls `shutdown()`.

## Built with

1. Authors :heart: for Open Source.


## Contributions

1. New ideas/techniques are welcomed.
2. Raise a Pull Request.

## License

This project is contribution to public domain and completely free for use, view [LICENSE.md](/license.md) file for details.