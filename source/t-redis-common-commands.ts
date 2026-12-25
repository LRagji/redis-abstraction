import { EventEmitter } from 'node:events';

interface IRedisRequiredCommands extends Pick<EventEmitter, 'on' | 'off'> {
    subscribe(channels: string[], listener: (message: string, channel: string) => void, bufferMode?: false): Promise<void>;
    unsubscribe(channels: string[], listener: (message: string, channel: string) => void, bufferMode?: false): Promise<void>;
    quit(): Promise<void>;
    close(): Promise<void>;
    connect(): Promise<void>;
    destroy(): void;
    multi(): this;
    exec(): Promise<(Error | null | any)[] | null>;
    execAsPipeline(): Promise<(Error | null | any)[] | null>;
    sendCommand(args: any[], options?: any): Promise<any>;
    withCommandOptions(options: any): any;
}

type TExclusion<T> = {
    [key in Exclude<string, keyof T>]: (argsLength: number, ...args: any[]) => Promise<any>;
}

/**
 * Type representing common commands for node-redis clients
 * This interface abstracts the common methods used in both Redis and Cluster clients.
 */
export type TRedisCommonCommands = TExclusion<IRedisRequiredCommands> & IRedisRequiredCommands;