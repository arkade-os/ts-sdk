import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { startDemo } from "./server.mjs";

const close = await startDemo();
let browser;
try {
    browser = await chromium.launch(
        process.env.CHROME_PATH
            ? { executablePath: process.env.CHROME_PATH }
            : { channel: "chrome" },
    );
    const context = await browser.newContext({
        viewport: { width: 1280, height: 940 },
        reducedMotion: "reduce",
    });
    context.setDefaultTimeout(15000);
    const errors = [];
    context.on("page", (page) => page.on("pageerror", (error) => errors.push(error.message)));
    const app = await context.newPage();
    await app.goto("http://127.0.0.1:4173/");
    const shot = async (page, name) => {
        if (process.env.SHOTS)
            await page.screenshot({
                path: process.env.SHOTS + "/" + name + ".png",
                fullPage: true,
            });
    };
    async function checkReconnect() {
        // Refuse the first resume at the relay, keeping the wallet and its grant live.
        let offline = true;
        await app.routeWebSocket(/:4175\/?$/, (socket) => {
            if (!offline) {
                socket.connectToServer();
                return;
            }
            socket.onMessage((raw) => {
                const [op, event] = JSON.parse(String(raw));
                if (op === "EVENT") socket.send(JSON.stringify(["OK", event.id, false, "offline"]));
            });
        });
        await app.reload();
        await app.getByText(/Could not reach/).waitFor();
        await shot(app, "reconnect");
        offline = false;
        await app.getByRole("button", { name: "Retry connection" }).click();
        await app.getByText("12,250 sats", { exact: true }).waitFor();
    }
    async function exercise(game, wallet) {
        await game.getByText("12,500 sats", { exact: true }).waitFor();
        await game.locator("#pay").click();
        await wallet.locator("#reject").click();
        await game.getByText(/declined/).waitFor();
        assert.equal(await wallet.locator("#amount").innerText(), "12,500 sats");
        await game.locator("#sign").click();
        await wallet.getByText("Sign a message?").waitFor();
        await shot(wallet, "sign");
        await wallet.locator("#approve").click();
        await game.getByText(/Pass verified/).waitFor();
        await game.locator("#pay").click();
        await wallet.getByText("Pay 250 simulated sats?").waitFor();
        await wallet.locator("#approve").click();
        await game.getByText("12,250 sats", { exact: true }).waitFor();
        if (game === app) await checkReconnect();
        await game.locator("#refund").click();
        await wallet.getByText("Sign a return?").waitFor();
        await wallet.locator("#approve").click();
        await game.getByText(/Return assembled locally/).waitFor();
        assert.equal(
            JSON.parse(await game.locator("#payload").textContent()).checkpoints.length,
            1,
        );
        await wallet.locator("#revoke").click();
        await game.locator("#refresh").click();
        await game.getByText(/revoked/).waitFor();
    }
    await app.locator("#browse").click();
    const frame = app.frameLocator("#app");
    await frame.locator("#connect").click();
    await app.getByText("Connect to Skyvault?").waitFor();
    await shot(app, "embedded");
    await app.locator("#approve").click();
    await exercise(frame, app);
    console.log("Embedded grant, decline, pass, payment, contract return and revoke passed");

    await app.locator("#switch a").click();
    await app.setViewportSize({ width: 390, height: 844 });
    async function openWallet() {
        await app.locator("#connect").click();
        await app.locator("#open").waitFor();
        await shot(app, "mobile");
        const popup = app.waitForEvent("popup");
        await app.locator("#open").click();
        const wallet = await popup;
        await wallet.locator("#approve").click();
        await app.locator("#accept").waitFor();
        return wallet;
    }
    const wallet = await openWallet();
    await app.reload();
    await app.locator("#accept").waitFor();
    assert.equal(
        await wallet.locator("#address").textContent(),
        await app.locator("#compare").textContent(),
    );
    await app.locator("#accept").click();
    await app.getByText("12,500 sats", { exact: true }).waitFor();
    await app.reload();
    await exercise(app, wallet);
    await wallet.close();
    await app.reload();
    await app.locator("#connect:enabled").waitFor();

    const lost = await openWallet();
    await app.locator("#accept").click();
    await app.getByText("12,500 sats", { exact: true }).waitFor();
    await lost.close();
    await app.reload();
    await app.getByRole("button", { name: "Forget connection" }).click();
    await app.getByText(/Disconnected/).waitFor();
    await app.reload();
    await app.locator("#connect:enabled").waitFor();
    assert.deepEqual(errors, []);
    console.log(
        "Relay resume after outage, address comparison, decline, pass, payment, contract return, revoke and forget passed",
    );
} finally {
    await browser?.close();
    await close();
}
