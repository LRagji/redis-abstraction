
interface IIORedisRequiredCommands {
    quit(): Promise<void>;
    disconnect(): void;
    multi(commands?: Array<Array<string | Buffer>>): IIORedisBatchCommands;
    pipeline(commands?: Array<Array<string | Buffer>>): IIORedisBatchCommands;
    exec(): Promise<(Error | null | any)[] | null>;
    defineCommand(commandName: string, definition: { lua: string }): void;
    call(commandName: string, ...args: any[]): Promise<any>;
    callBuffer(commandName: string, ...args: any[]): Promise<any>;
}

interface IIORedisBatchCommands {
    callBuffer(commandName: string, ...args: any[]): this;
    exec(): Promise<(Error | null | any)[] | null>;
}

type TExclusion<T> = {
    [key in Exclude<string, keyof T>]: (argsLength: number, ...args: any[]) => Promise<any>;
}

/**
 * Type representing common commands for ioredis clients
 * This interface abstracts the common methods used in both Redis and Cluster clients.
 */
export type TIORedisCommonCommands = TExclusion<IIORedisRequiredCommands> & IIORedisRequiredCommands;
