
interface IRedisRequiredCommands {
    quit(): Promise<void>;
    close(): Promise<void>;
    connect(): Promise<void>;
    destroy(): void;
    multi(): this;
    exec(): Promise<(Error | null | any)[] | null>;
    execAsPipeline(): Promise<(Error | null | any)[] | null>;
    sendCommand(args: any[], options?: any): Promise<any>;
    subscribe(channel: string, listener: (message: string, channel: string) => unknown): Promise<void>;
    unsubscribe(channel?: string): Promise<void>;
}

type TExclusion<T> = {
    [key in Exclude<string, keyof T>]: (argsLength: number, ...args: any[]) => Promise<any>;
}

/**
 * Type representing common commands for node-redis clients
 * This interface abstracts the common methods used in both Redis and Cluster clients.
 */
export type TRedisCommonCommands = TExclusion<IRedisRequiredCommands> & IRedisRequiredCommands;