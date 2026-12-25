/**
 * Interface used to abstract a Redis client/connection for this package.
 */
/** Options supported by single-command execution. */
export interface IRunOptions {
    /** Return bulk string replies as Buffer instead of UTF-8 strings. Defaults to false. */
    returnBuffers?: boolean;
}

export interface ISubscriptionHandlers {
    /** Messages are UTF-8 strings. Async handler failures are forwarded to onError. */
    onMessage(message: string, channel: string): void | Promise<void>;
    /** Handles runtime connection and message-handler errors. Must not throw. */
    onError(error: Error): void;
}

export interface IRedisClientPool {
    /**
     * Acquires and exclusively reserves a connection for channel Pub/Sub.
     * Resolves after Redis acknowledges every channel. Do not acquire the token beforehand.
     * Identical subscriptions are idempotent; changing channels or handlers requires unsubscribe first.
     */
    subscribe(token: string, channels: string[], handlers: ISubscriptionHandlers): Promise<void>;
    /**
     * Unsubscribes every channel owned by the token, removes handlers, and releases its connection.
     * Unknown subscription tokens are a no-op. Failed unsubscription discards the connection.
     */
    unsubscribe(token: string): Promise<void>;
    /**
     * This method acquires a redis client instance from a pool of redis clients with token as an identifier/handle.
     * @param token A unique string used to acquire a redis client instance against. Treat this as redis client handle.
     */
    acquire(token: string): Promise<void>
    /**
     * This method releases the acquired redis client back into the pool.
     * Subscription-owned tokens are unsubscribed before their connection is released.
     * @param token A unique string used when acquiring client via {@link acquire} method
     */
    release(token: string): Promise<void>
    /**
     * Signals a dispose method to the pool stating no more clients will be needed, do not call any methods post calling shutdown. 
     */
    [Symbol.asyncDispose](): Promise<void>;
    shutdown(): Promise<void>
    /**
      * Executes a single command on an acquired connection.
      * @param token Token used to acquire the connection.
      * @param commandArgs Command and arguments, which may include strings or buffers. Eg:["set","key","value"]
      * @param options Set returnBuffers to true to receive bulk string replies as Buffer values.
      * @returns The command result. Bulk string replies are UTF-8 strings by default.
     */
    run(token: string, commandArgs: Array<string | Buffer>, options?: IRunOptions): Promise<any>
    /**
      * Executes commands sequentially in one trip to Redis.
      * @param token Token used to acquire the connection.
      * @param commands Commands and arguments to execute. Eg:[["set","key","value"],["get","key"]]
     * @param transaction Run commands as a transaction when true, or as a pipeline when false.
     * @param options Set returnBuffers to true to receive bulk string replies as Buffer values.
      * @returns Results for the commands.
     */
    pipeline(token: string, commands: Array<Array<string | Buffer>>, transaction: boolean, options?: IRunOptions): Promise<any>;
    /**
     * This method is used to execute a lua script on redis connection.
     * @param token token string which was used to acquire.
     * @param filePath Full file path of the lua script to be executed Eg: path.join(__dirname, "script.lua")
     * @param keys Array of strings, Keys to be passsed to the script. 
     * @param args Array of strings, Arguments to be passed to the script.
     */
    script(token: string, filePath: string, keys: string[], args: string[]): Promise<any>

    /**
     * This method should provide unique token for a given prefix.
     * @param prefix An identity string for token to prepend.
     */
    generateUniqueToken(prefix: string): string;

    /**
     * This method should initialize the pool and all the required resources before acquiring any client. Call this method before calling any method.
     */
    initialize(): Promise<void>;

}