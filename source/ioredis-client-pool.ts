import crypto from 'node:crypto';
import fs from 'node:fs';

import { IRedisClientPool, IRunOptions, ISubscriptionHandlers } from "./i-redis-client-pool";
import { TIORedisCommonCommands, TIORedisExecResult } from "./t-ioredis-common-commands";
import { RedisSubscriptions, assertRegularCommand } from './redis-subscriptions';

function createInstance<T>(c: new (...args: any) => T, args: any[] = []): T { return new c(...args); }

/**
 * A Redis Client Pool implementation using ioredis library
 * @template redisConnectionType Type of the ioredis connection (Redis or Cluster)
 */
export class IORedisClientPool<redisConnectionType extends TIORedisCommonCommands> implements IRedisClientPool {
    private poolRedisClients: redisConnectionType[];
    private activeRedisClients: Map<string, redisConnectionType>;
    private filenameToCommand = new Map<string, string>();
    private redisConnectionCreator: () => redisConnectionType;
    private idlePoolSize: number;
    private totalConnectionCounter = 0;
    private readonly subscriptions: RedisSubscriptions<redisConnectionType>;

    constructor(redisConnectionCreator: () => redisConnectionType, idlePoolSize = 6,
        private readonly nodeFSModule: typeof fs = fs,
        private readonly nodeCryptoModule: typeof crypto = crypto) {
        this.poolRedisClients = Array.from({ length: idlePoolSize }, (_) => redisConnectionCreator());
        this.totalConnectionCounter += idlePoolSize;
        this.activeRedisClients = new Map<string, redisConnectionType>();
        this.redisConnectionCreator = redisConnectionCreator;
        this.idlePoolSize = idlePoolSize;
        this.subscriptions = new RedisSubscriptions({
            isAcquired: token => this.activeRedisClients.has(token),
            acquire: async token => {
                this.acquireConnection(token);
                const client = this.activeRedisClients.get(token);
                if (client === undefined) {
                    throw new Error('Failed to acquire Redis subscription connection');
                }
                return client;
            },
            release: (token, discard) => this.releaseConnection(token, discard),
            discard: client => { client.disconnect(); },
            attach: (client, message, error, end) => {
                const listener = (channel: string, value: string) => { message(value, channel); };
                client.on('message', listener);
                client.on('error', error);
                client.on('end', end);
                return () => {
                    client.off('message', listener);
                    client.off('error', error);
                    client.off('end', end);
                };
            },
            subscribe: async (client, channels) => { await client.subscribe(...channels); },
            unsubscribe: async (client, channels) => { await client.unsubscribe(...channels); }
        });
    }

    public initialize(): Promise<void> {
        // ioredis creates connection lazily on first command, so we don't need to do anything here.
        return Promise.resolve();
    }

    public generateUniqueToken(prefix: string) {
        return `${prefix}-${this.nodeCryptoModule.randomUUID()}`;
    }

    public async shutdown() {
        try {
            await this.subscriptions.shutdown();
        }
        finally {
            const waitHandles = [...this.poolRedisClients, ...Array.from(this.activeRedisClients.values())]
                .map(async _ => { await _.quit(); _.disconnect(); });
            await Promise.allSettled(waitHandles);
            this.poolRedisClients = [];
            this.activeRedisClients.clear();
            this.totalConnectionCounter = 0;
        }
    }

    public async acquire(token: string) {
        this.subscriptions.assertOpen();
        this.subscriptions.assertNotSubscribed(token);
        this.acquireConnection(token);
    }

    private acquireConnection(token: string): void {
        if (!this.activeRedisClients.has(token)) {
            const availableClient = this.poolRedisClients.pop() || (() => { this.totalConnectionCounter += 1; return this.redisConnectionCreator(); })();
            this.activeRedisClients.set(token, availableClient);
        }
    }

    public async release(token: string) {
        if (this.subscriptions.has(token)) {
            await this.unsubscribe(token);
            return;
        }
        await this.releaseConnection(token);
    }

    private async releaseConnection(token: string, discard = false): Promise<void> {
        const releasedClient = this.activeRedisClients.get(token);
        if (releasedClient == undefined) {
            return;
        }
        this.activeRedisClients.delete(token);
        if (discard) {
            releasedClient.disconnect();
        }
        else if (this.poolRedisClients.length < this.idlePoolSize) {
            this.poolRedisClients.push(releasedClient);
        }
        else {
            await releasedClient.quit();
            releasedClient.disconnect();
        }
    }

    public subscribe(token: string, channels: string[], handlers: ISubscriptionHandlers): Promise<void> {
        return this.subscriptions.subscribe(token, channels, handlers);
    }

    public unsubscribe(token: string): Promise<void> {
        return this.subscriptions.unsubscribe(token);
    }

    public async run(token: string, commandArgs: Array<string | Buffer>, options?: IRunOptions) {
        this.subscriptions.assertNotSubscribed(token);
        assertRegularCommand(commandArgs);
        const redisClient = this.activeRedisClients.get(token);
        if (redisClient == undefined) {
            throw new Error("Please acquire a client with proper token");
        }
        const [commandName, ...args] = commandArgs;
        if (typeof commandName !== 'string') {
            throw new Error("Redis command name must be a string");
        }
        if (options?.returnBuffers === true) {
            return await redisClient.callBuffer(commandName, ...args);
        }
        return await redisClient.call(commandName, ...args);
    }

    public async pipeline(token: string, commands: Array<Array<string | Buffer>>, transaction = true, options?: IRunOptions) {
        this.subscriptions.assertNotSubscribed(token);
        commands.forEach(assertRegularCommand);
        const redisClient = this.activeRedisClients.get(token);
        if (redisClient == undefined) {
            throw new Error("Please acquire a client with proper token");
        }
        const batch = transaction === true ? redisClient.multi([]) : redisClient.pipeline([]);
        for (const [commandName, ...args] of commands) {
            if (typeof commandName !== 'string') {
                throw new Error("Redis command name must be a string");
            }
            if (options?.returnBuffers === true) {
                batch.callBuffer(commandName, ...args);
            }
            else {
                batch.call(commandName, ...args);
            }
        }
        let result: TIORedisExecResult = await batch.exec();
        result ??= [];
        return result.map(r => {
            let err = r[0];
            if (err != null) {
                throw err;
            }
            return r[1];
        });
    }

    public async script(token: string, filePath: string, keys: string[], args: any[]) {
        this.subscriptions.assertNotSubscribed(token);
        const redisClient = this.activeRedisClients.get(token);
        if (redisClient == undefined) {
            throw new Error("Please acquire a client with proper token");
        }
        let command = this.filenameToCommand.get(filePath);
        if (command == null || redisClient[command] == null) {
            const contents = await this.nodeFSModule.promises.readFile(filePath, { encoding: "utf-8" });
            command = this.MD5Hash(contents);
            redisClient.defineCommand(command, { lua: contents });
            this.filenameToCommand.set(filePath, command);
        }
        return await redisClient[command](keys.length, keys, args);
    }

    public info() {
        const returnObj = {
            "Idle Size": this.idlePoolSize,
            "Current Active": this.activeRedisClients.size,
            "Pooled Connection": this.poolRedisClients.length,
            "Peak Connections": this.totalConnectionCounter
        };
        this.totalConnectionCounter = 0;
        return returnObj;
    }

    private MD5Hash(value: string): string {
        return this.nodeCryptoModule.createHash('md5').update(value).digest('hex');
    }

    public static IORedisClientClusterFactory(connectionDetails: string[], redisClass: new (...args: any) => TIORedisCommonCommands, clusterClass: new (...args: any) => TIORedisCommonCommands,
        parseURLFunction: (url: string) => Record<string, any>, instanceInjection: <T>(c: new (...args: any) => T, args: any[]) => T = createInstance): TIORedisCommonCommands {
        const distinctConnections = new Set<string>(connectionDetails);
        if (distinctConnections.size === 0) {
            throw new Error("Incorrect or Invalid Connection details, cannot be empty");
        }

        if (connectionDetails.length > distinctConnections.size || distinctConnections.size > 1) {
            const parsedRedisURl = parseURLFunction(connectionDetails[0]);//Assuming all have same password(they should have finally its a cluster)
            const awsElasticCacheOptions = {
                dnsLookup: (address: string, callback: any) => callback(null, address),
                redisOptions: {
                    tls: connectionDetails[0].startsWith("rediss:") == true ? {} : undefined,
                    password: parsedRedisURl.password as string | undefined,
                    maxRedirections: 32
                },
            }
            return instanceInjection<TIORedisCommonCommands>(clusterClass, [Array.from(distinctConnections.values()), awsElasticCacheOptions]);
        }
        else {
            return instanceInjection<TIORedisCommonCommands>(redisClass, [connectionDetails[0]]);
        }
    }

    public [Symbol.asyncDispose](): Promise<void> {
        return this.shutdown();
    }
}
