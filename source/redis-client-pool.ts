import crypto from 'node:crypto';
import fs from 'node:fs';

import { IRedisClientPool, IRunOptions } from "./i-redis-client-pool";
import { TRedisCommonCommands } from './t-redis-common-commands';

// Node-redis RESP_TYPES.BLOB_STRING is 36; keep the literal to avoid a runtime dependency.
const RESP_BLOB_STRING = 36;

export class RedisClientPool<redisConnectionType extends TRedisCommonCommands> implements IRedisClientPool {

    private totalConnectionCounter = 0;
    private poolRedisClients: redisConnectionType[];
    private activeRedisClients: Map<string, redisConnectionType>;

    constructor(private readonly redisConnectionCreator: () => redisConnectionType, private idlePoolSize = 6,
        private readonly nodeFSModule: typeof fs = fs,
        private readonly nodeCryptoModule: typeof crypto = crypto) {
        this.poolRedisClients = Array.from({ length: idlePoolSize }, (_) => redisConnectionCreator());
        this.totalConnectionCounter += idlePoolSize;
        this.activeRedisClients = new Map<string, redisConnectionType>();
    }

    public async initialize(): Promise<void> {
        const initHandles = this.poolRedisClients.map(async _ => { await _.connect(); });
        await Promise.allSettled(initHandles);
    }

    public async acquire(token: string): Promise<void> {
        if (!this.activeRedisClients.has(token)) {
            const availableClient = this.poolRedisClients.pop() || (() => { this.totalConnectionCounter += 1; return this.redisConnectionCreator(); })();
            if (((availableClient.isOpen as unknown as boolean) && (availableClient.isReady as unknown as boolean)) === false) {
                //For some reason the new Redis client closes connection if the connection is left idle for a while. So we need to check if the connection is open before using it.
                await availableClient.connect();
            }
            this.activeRedisClients.set(token, availableClient);
        }
    }

    public async release(token: string): Promise<void> {
        const releasedClient = this.activeRedisClients.get(token);
        if (releasedClient == undefined) {
            return;
        }
        this.activeRedisClients.delete(token);
        if (this.poolRedisClients.length < this.idlePoolSize) {
            this.poolRedisClients.push(releasedClient);
        }
        else {
            await this.closeClient(releasedClient);
        }
    }

    private async closeClient(client: redisConnectionType): Promise<void> {
        if (typeof client.close === "function") {
            await client.close();
            return;
        }
        if (typeof client.quit === "function") {
            await client.quit();
            return;
        }
        if (typeof client.destroy === "function") {
            await client.destroy();
            return;
        }
    }

    public async shutdown(): Promise<void> {
        const waitHandles = [...this.poolRedisClients, ...Array.from(this.activeRedisClients.values())]
            .map(async _ => this.closeClient(_));
        await Promise.allSettled(waitHandles);

        this.poolRedisClients = [];
        this.activeRedisClients.clear();
        this.totalConnectionCounter = 0;
    }

    public async run(token: string, commandArgs: Array<string | Buffer>, options?: IRunOptions): Promise<any> {
        const redisClient = this.activeRedisClients.get(token);
        if (redisClient == undefined) {
            throw new Error("Please acquire a client with proper token");
        }

        if (options?.returnBuffers === true) {
            return await redisClient.sendCommand(commandArgs, { typeMapping: { [RESP_BLOB_STRING]: Buffer } });
        }
        return await redisClient.sendCommand(commandArgs);
    }

    public async pipeline(token: string, commands: Array<Array<string | Buffer>>, transaction: boolean, options?: IRunOptions): Promise<any> {

        const redisClient = this.activeRedisClients.get(token);
        if (redisClient == undefined) {
            throw new Error("Please acquire a client with proper token");
        }
        const commandClient = options?.returnBuffers === true
            ? redisClient.withCommandOptions({ typeMapping: { [RESP_BLOB_STRING]: Buffer } })
            : redisClient;
        const transactionContext = commandClient.multi();
        for (const cmd of commands) {
            // @ts-ignore
            transactionContext.addCommand(cmd);
        }
        return transaction === true ? await transactionContext.exec() : await transactionContext.execAsPipeline();
    }

    public script(token: string, filePath: string, keys: string[], args: string[]): Promise<any> {
        throw new Error("Method not implemented.");
    }

    public generateUniqueToken(prefix: string): string {
        return `${prefix}-${this.nodeCryptoModule.randomUUID()}`;
    }

    public [Symbol.asyncDispose](): Promise<void> {
        return this.shutdown();
    }
}