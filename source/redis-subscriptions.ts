import { ISubscriptionHandlers } from './i-redis-client-pool';

type MessageListener = (message: string, channel: string) => void;

interface SubscriptionAdapter<Client> {
    isAcquired(token: string): boolean;
    acquire(token: string): Promise<Client>;
    release(token: string, discard: boolean): Promise<void>;
    discard(client: Client): void | Promise<void>;
    attach(client: Client, message: MessageListener, error: (error: unknown) => void, end: () => void): () => void;
    subscribe(client: Client, channels: string[], message: MessageListener): Promise<void>;
    unsubscribe(client: Client, channels: string[], message: MessageListener): Promise<void>;
}

interface Subscription<Client> {
    channels: string[];
    handlers: ISubscriptionHandlers;
    active: boolean;
    ready: Promise<void>;
    stopping?: Promise<void>;
    client?: Client;
    detach?: () => void;
    message: MessageListener;
    error(error: unknown): void;
    end(): void;
}

const subscriptionCommands = new Set([
    'SUBSCRIBE', 'UNSUBSCRIBE', 'PSUBSCRIBE', 'PUNSUBSCRIBE', 'SSUBSCRIBE', 'SUNSUBSCRIBE'
]);

export function assertRegularCommand(command: Array<string | Buffer>): void {
    const name = command[0];
    if (name !== undefined && subscriptionCommands.has(name.toString().toUpperCase())) {
        throw new Error('Use subscribe() and unsubscribe() for Pub/Sub commands');
    }
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

/** Shares reservation and cleanup rules while keeping client-specific Pub/Sub APIs in adapters. */
export class RedisSubscriptions<Client> {
    private readonly sessions = new Map<string, Subscription<Client>>();
    private closing = false;

    constructor(private readonly adapter: SubscriptionAdapter<Client>) { }

    public has(token: string): boolean {
        return this.sessions.has(token);
    }

    public assertOpen(): void {
        if (this.closing) {
            throw new Error('Redis pool is shutting down or has been shut down');
        }
    }

    public assertNotSubscribed(token: string): void {
        if (this.has(token)) {
            throw new Error('Token is reserved for Pub/Sub; call unsubscribe() before using it for commands');
        }
    }

    public async subscribe(token: string, channels: string[], handlers: ISubscriptionHandlers): Promise<void> {
        this.assertOpen();
        if (typeof token !== 'string' || token.length === 0) {
            throw new Error('Subscription token must be a non-empty string');
        }
        const channelList = Array.isArray(channels) ? [...channels] : undefined;
        if (channelList === undefined || channelList.length === 0 || !channelList.every(channel => typeof channel === 'string')) {
            throw new Error('Subscription channels must be a non-empty array of strings');
        }
        if (handlers === undefined || handlers === null ||
            typeof handlers.onMessage !== 'function' || typeof handlers.onError !== 'function') {
            throw new Error('Subscription handlers must provide onMessage and onError functions');
        }
        const uniqueChannels = [...new Set(channelList)];
        const existing = this.sessions.get(token);
        if (existing !== undefined) {
            if (existing.stopping !== undefined) {
                throw new Error('Subscription is being unsubscribed');
            }
            if (existing.channels.length !== uniqueChannels.length ||
                !uniqueChannels.every(channel => existing.channels.includes(channel)) ||
                existing.handlers.onMessage !== handlers.onMessage || existing.handlers.onError !== handlers.onError) {
                throw new Error('Token already owns a different subscription');
            }
            return existing.ready;
        }
        if (this.adapter.isAcquired(token)) {
            throw new Error('Token is already acquired; use a separate token for Pub/Sub');
        }
        const session: Subscription<Client> = {
            channels: uniqueChannels,
            handlers: { onMessage: handlers.onMessage, onError: handlers.onError },
            active: true,
            ready: Promise.resolve(),
            message: (message, channel) => {
                if (!session.active || !session.channels.includes(channel)) {
                    return;
                }
                try {
                    const result = session.handlers.onMessage(message, channel);
                    if (result !== undefined) {
                        void result.catch(session.error);
                    }
                }
                catch (error) {
                    session.error(error);
                }
            },
            error: error => { session.handlers.onError(toError(error)); },
            end: () => {
                if (!session.active) {
                    return;
                }
                session.active = false;
                session.stopping = session.ready.then(() => this.remove(token, session, true));
                void session.stopping.catch(session.error);
                session.error(new Error('Redis subscription connection ended'));
            }
        };
        this.sessions.set(token, session);
        session.ready = Promise.resolve().then(() => this.start(token, session));
        return session.ready;
    }

    private async start(token: string, session: Subscription<Client>): Promise<void> {
        try {
            session.client = await this.adapter.acquire(token);
            session.detach = this.adapter.attach(session.client, session.message, session.error, session.end);
            await this.adapter.subscribe(session.client, session.channels, session.message);
        }
        catch (error) {
            await this.fail(token, session, error);
        }
    }

    public async unsubscribe(token: string): Promise<void> {
        const session = this.sessions.get(token);
        if (session === undefined) {
            return;
        }
        if (session.stopping === undefined) {
            session.active = false;
            session.stopping = session.ready.then(async () => {
                if (session.client === undefined) {
                    throw new Error('Subscription has no acquired connection');
                }
                try {
                    await this.adapter.unsubscribe(session.client, session.channels, session.message);
                }
                catch (error) {
                    await this.fail(token, session, error);
                }
                await this.remove(token, session, false);
            });
        }
        return session.stopping;
    }

    private async fail(token: string, session: Subscription<Client>, error: unknown): Promise<never> {
        try {
            await this.remove(token, session, true);
        }
        catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Redis subscription and cleanup failed');
        }
        throw error;
    }

    private async remove(token: string, session: Subscription<Client>, discard: boolean): Promise<void> {
        session.active = false;
        const errors: unknown[] = [];
        try {
            session.detach?.();
        }
        catch (error) {
            errors.push(error);
        }
        const shouldDiscard = discard || errors.length > 0;
        try {
            if (session.client !== undefined) {
                await this.adapter.release(token, shouldDiscard);
            }
        }
        catch (error) {
            errors.push(error);
            if (!shouldDiscard && session.client !== undefined) {
                try {
                    await this.adapter.discard(session.client);
                }
                catch (cleanupError) {
                    errors.push(cleanupError);
                }
            }
        }
        finally {
            this.sessions.delete(token);
        }
        if (errors.length > 0) {
            throw new AggregateError(errors, 'Failed to release Redis subscription connection');
        }
    }

    public async shutdown(): Promise<void> {
        this.closing = true;
        const results = await Promise.allSettled([...this.sessions.keys()].map(token => this.unsubscribe(token)));
        const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
        if (errors.length > 0) {
            throw new AggregateError(errors, 'Failed to shut down Redis subscriptions');
        }
    }
}
