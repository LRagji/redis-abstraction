import { EventEmitter } from 'node:events';

interface IIORedisRequiredCommands extends Pick<EventEmitter, 'on' | 'off'> {
    subscribe(...channels: string[]): Promise<unknown>;
    unsubscribe(...channels: string[]): Promise<unknown>;
    quit(): Promise<void>;
    disconnect(): void;
    multi(commands?: Array<Array<string | Buffer>>): IIORedisBatchCommands;
    pipeline(commands?: Array<Array<string | Buffer>>): IIORedisBatchCommands;
    exec(): Promise<TIORedisExecResult>;
    defineCommand(commandName: string, definition: { lua: string }): void;
    call(commandName: string, ...args: any[]): Promise<any>;
    callBuffer(commandName: string, ...args: any[]): Promise<any>;
}

interface IIORedisBatchCommands {
    call(commandName: string, ...args: any[]): this;
    callBuffer(commandName: string, ...args: any[]): this;
    exec(): Promise<TIORedisExecResult>;
}

type TExclusion<T> = {
    [key in Exclude<string, keyof T>]: (argsLength: number, ...args: any[]) => Promise<any>;
}
export type TIORedisExecResult = Array<[error: Error | null, result: unknown]> | null;

/**
 * Type representing common commands for ioredis clients
 * This interface abstracts the common methods used in both Redis and Cluster clients.
 */
export type TIORedisCommonCommands = TExclusion<IIORedisRequiredCommands> & IIORedisRequiredCommands;