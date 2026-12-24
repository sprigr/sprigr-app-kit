import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { correlateShopifyOrder, pingHelloMarketplace } from '../src/handlers/cross-tenant';
import { fakeSprigr, makeEnv } from './__helpers__/fake-env';

type Dependency = { app: unknown; tools: string[] };
const manifest = JSON.parse(readFileSync(new URL('../sprigr-app.json', import.meta.url), 'utf8')) as { app_dependencies: Dependency[] };

const toolsOn = (app: string) => manifest.app_dependencies.filter((d) => d.app === app).flatMap((d) => d.tools);

describe('every tool called on another app is declared in app_dependencies', () => {
  it('the hello-marketplace ping', async () => {
    const { host, calls } = fakeSprigr();
    await pingHelloMarketplace(makeEnv({ SPRIGR: host }));
    expect(toolsOn('hello-marketplace')).toContain(calls[0]!.args[0]);
  });

  it('the Shopify order lookup', async () => {
    const { host, calls } = fakeSprigr();
    await correlateShopifyOrder(makeEnv({ SPRIGR: host }), 'int_shop');
    expect(toolsOn('shopify')).toContain((calls[0]!.args[0] as { tool: string }).tool);
  });
});
