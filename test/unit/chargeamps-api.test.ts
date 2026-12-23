import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChargeAmpsApi } from '../../src/chargeamps-api';

function token(exp: number): string {
    return `x.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.y`;
}

test('logs in and requests owned chargepoints', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (url: string, init: RequestInit): Response => {
        calls.push({ url, init });
        if (url.endsWith('/api/v5/auth/login')) {
            return new Response(JSON.stringify({ token: token(9999), refreshToken: 'refresh' }), { status: 200 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
    };

    const api = createApi(fetchImpl);

    await api.getChargePoints();

    assert.equal(calls[0].url, 'https://example.test/api/v5/auth/login');
    assert.equal(calls[1].url, 'https://example.test/api/v5/chargepoints/owned');
    assert.equal((calls[1].init.headers as Record<string, string>).Authorization, `Bearer ${token(9999)}`);
});

test('uses refresh token when access token expires', async () => {
    const urls: string[] = [];
    const fetchImpl = (url: string): Response => {
        urls.push(url);
        if (url.endsWith('/api/v5/auth/login')) {
            return new Response(JSON.stringify({ token: token(101), refreshToken: 'refresh-1' }), { status: 200 });
        }
        if (url.endsWith('/api/v5/auth/refreshToken')) {
            return new Response(JSON.stringify({ token: token(9999), refreshToken: 'refresh-2' }), { status: 200 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
    };

    const api = createApi(fetchImpl);

    await api.getChargePoints();
    await api.getChargePoints();

    assert.deepEqual(urls, [
        'https://example.test/api/v5/auth/login',
        'https://example.test/api/v5/chargepoints/owned',
        'https://example.test/api/v5/auth/refreshToken',
        'https://example.test/api/v5/chargepoints/owned',
    ]);
});

function createApi(
    fetchImpl: (url: string, init: RequestInit) => Response | Promise<Response>,
    timeoutMs?: number,
): ChargeAmpsApi {
    return new ChargeAmpsApi({
        email: 'mail@example.test',
        password: 'secret',
        apiKey: 'api-key',
        apiBaseUrl: 'https://example.test',
        fetchImpl: (async (url: string, init: RequestInit) => fetchImpl(url, init)) as typeof fetch,
        now: () => 100,
        timeoutMs,
    });
}

const login = (exp = 9999): Response => new Response(JSON.stringify({ token: token(exp), refreshToken: 'r' }));

test('logs in again once when the server rejects the token', async () => {
    const urls: string[] = [];
    let rejected = false;
    const api = createApi(url => {
        urls.push(url.replace('https://example.test/api/v5', ''));
        if (url.includes('/auth/')) {
            return login();
        }
        if (!rejected) {
            rejected = true;
            return new Response('', { status: 401 });
        }
        return new Response('[]');
    });
    assert.deepEqual(await api.getChargePoints(), []);
    assert.deepEqual(urls, ['/auth/login', '/chargepoints/owned', '/auth/login', '/chargepoints/owned']);
});

test('does not repeat endlessly on permanent 401', async () => {
    let requests = 0;
    const api = createApi(url => {
        if (url.includes('/auth/')) {
            return login();
        }
        requests++;
        return new Response('', { status: 401 });
    });
    await assert.rejects(api.getChargePoints(), /HTTP 401/);
    assert.equal(requests, 2);
});

test('parallel requests share one authentication', async () => {
    let logins = 0;
    const api = createApi(url => {
        if (url.includes('/auth/')) {
            logins++;
            return login();
        }
        return new Response('{}');
    });
    await Promise.all([api.getChargePointStatus('a'), api.getChargePointSettings('a')]);
    assert.equal(logins, 1);
});

test('cancels requests that take too long', async () => {
    const hang = (init: RequestInit): Promise<Response> =>
        new Promise((_resolve, reject) => {
            const keepAlive = setTimeout(() => undefined, 5000);
            init.signal?.addEventListener('abort', () => {
                clearTimeout(keepAlive);
                reject(init.signal?.reason as Error);
            });
        });
    await assert.rejects(createApi((_url, init) => hang(init), 20).getChargePoints(), { name: 'TimeoutError' });
    const api = createApi((_url, init) => hang(init));
    const request = api.getChargePoints();
    api.destroy();
    await assert.rejects(request, /stopping/);
});
