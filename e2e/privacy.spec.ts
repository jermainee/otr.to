import {BrowserContext, expect, test} from "@playwright/test";
import {openAsHost, openConversation} from "./support/conversation";

/**
 * Collects every request that goes to anyone but otr.to itself, and stops it
 * there, so that running the tests does not tell them anything either.
 */
async function requestsElsewhere(context: BrowserContext, home: string): Promise<string[]> {
    const elsewhere: string[] = [];

    await context.route(url => url.origin !== new URL(home).origin, route => {
        elsewhere.push(route.request().url());

        return route.abort();
    });

    return elsewhere;
}

test('the start page contacts nobody else', async ({context, baseURL}) => {
    const elsewhere = await requestsElsewhere(context, baseURL);
    const host = await openAsHost(context);

    await host.waitForLoadState('networkidle');

    expect(elsewhere).toEqual([]);
});

test('a page opened with a chat link, which has the key in its address, contacts nobody else', async ({context, baseURL}) => {
    const elsewhere = await requestsElsewhere(context, baseURL);
    const {guest} = await openConversation(context);

    await guest.waitForLoadState('networkidle');

    expect(elsewhere).toEqual([]);
});

test('the page’s policy blocks scripts, images and requests from and to other sites', async ({context, baseURL}) => {
    const elsewhere = await requestsElsewhere(context, baseURL);
    const {guest} = await openConversation(context);

    await guest.evaluate(async () => {
        const settled = (element: HTMLElement) => new Promise(resolve => {
            element.onload = element.onerror = resolve;
            document.body.append(element);
        });

        await Promise.all([
            settled(Object.assign(document.createElement('script'), {src: 'https://tracker.example/script.js'})),
            settled(Object.assign(document.createElement('img'), {src: 'https://tracker.example/image.png?' + location.hash.slice(1)})),
            fetch('https://tracker.example/collect?' + location.hash.slice(1)).catch(() => undefined),
        ]);
    });

    expect(elsewhere).toEqual([]);
});
