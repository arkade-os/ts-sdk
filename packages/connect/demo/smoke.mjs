import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chromium } from "playwright-core";
import { startDemo } from "./server.mjs";

let close = await startDemo();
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
    async function checkReconnect(wallet) {
        // Drop both sockets and the relay's entire event history after the purchase.
        await close();
        await wallet.getByText(/Relay offline/).waitFor();
        await app.locator("#refresh").click();
        const retry = app.getByRole("button", { name: "Retry connection" });
        await retry.click();
        await app.getByText(/Could not reach/).waitFor();
        await shot(app, "reconnect");
        close = await startDemo();
        // The wallet waits up to 30 seconds between two attempts.
        await wallet.getByText("Local relay", { exact: true }).waitFor({ timeout: 40_000 });
        await retry.click();
        await app.getByText(/Connected. Your wallet/).waitFor();
        await app.getByText("12,250 sats", { exact: true }).waitFor();
        await reloadWallet(wallet);
        await app.locator("#refresh").click();
        await app.getByText("Balance updated.").waitFor();
    }
    async function reloadWallet(wallet) {
        await wallet.reload();
        await wallet.getByText("Access granted to Skyvault").waitFor();
        assert.equal(await wallet.locator("#approval").isVisible(), false);
    }
    async function exercise(game, wallet) {
        await game.getByText("12,500 sats", { exact: true }).waitFor();
        await game.locator("#pay").click();
        await wallet.locator("#reject").click();
        await game.getByText(/declined/).waitFor();
        assert.equal(await wallet.locator("#amount").innerText(), "12,500 sats");
        await wallet.getByText(/No payments recorded/).waitFor();
        assert.equal(await wallet.locator("#receipts details").count(), 0);
        assert.equal(await game.locator("#pay").isVisible(), true);
        await game.locator("#sign").click();
        await wallet.getByText("Sign a message?").waitFor();
        await wallet.getByText("App label · unsigned").waitFor();
        await wallet.getByText("Sky pass", { exact: true }).waitFor();
        await wallet.getByText("kind · 1 byte · little-endian integer").waitFor();
        await wallet.getByText("Matches your payout program").waitFor();
        await shot(wallet, game === app ? "sign-relay" : "sign");
        await wallet.getByText("Inspect 44 bytes and digest").click();
        const { payoutProgram } = JSON.parse(await wallet.locator("#payload").textContent()).wallet;
        const bytes = Buffer.concat([
            Buffer.from("skyvault-v1"),
            Buffer.from("02" + payoutProgram, "hex"),
        ]);
        const digest = createHash("sha256").update(bytes).digest("hex");
        assert.equal(await wallet.locator("#preimage").innerText(), bytes.toString("hex"));
        assert.equal(await wallet.locator("#digest").innerText(), digest);
        await shot(wallet, game === app ? "bytes-relay" : "bytes");
        await wallet.locator("#approve").click();
        await game.getByText(/Pass verified/).waitFor();
        assert.equal(JSON.parse(await game.locator("#payload").textContent()).digest, digest);
        await game.locator("#pay").click();
        await wallet.getByText("Pay 250 simulated sats?").waitFor();
        assert.equal(await wallet.locator("#signing-details").isVisible(), false);
        assert.equal(await wallet.locator("#signing-note").isVisible(), false);
        const recipient = await wallet.locator("#facts dd").first().textContent();
        await wallet.locator("#approve").click();
        await game.getByText("12,250 sats", { exact: true }).waitFor();
        const { receipt } = JSON.parse(await game.locator("#payload").textContent());
        assert.match(receipt, /^[a-f0-9]{64}$/);
        const entries = wallet.locator("#receipts details");
        assert.equal(await entries.count(), 1);
        assert.ok((await entries.textContent()).includes(receipt));
        assert.ok((await entries.textContent()).includes(recipient));
        if (game === app) await checkReconnect(wallet);
        else {
            // Spend the remaining simulated balance through the embedded wallet.
            for (let remaining = 12250; remaining > 0; remaining -= 250) {
                await game.locator("#pay").click();
                await wallet.locator("#approve").click();
            }
            await game.getByText("0 sats", { exact: true }).waitFor();
            await game.getByText(/A glider costs 250 sats/).waitFor();
            assert.equal(await game.locator("#pay").isVisible(), false);
            assert.equal(await game.locator("#check-payment").isVisible(), false);
            await shot(wallet, "empty-balance");
        }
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
        await game.getByText("Connection ended").waitFor();
        assert.equal(await entries.count(), game === app ? 1 : 50);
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
    await app.locator("#connect").click();
    await app.locator("#open").waitFor();
    const refused = await context.newPage();
    let refuse = true;
    await refused.routeWebSocket(/:4175\/?$/, (socket) => {
        if (!refuse) return socket.connectToServer();
        socket.onMessage((raw) => {
            const [op, event] = JSON.parse(String(raw));
            if (op === "EVENT" && event.kind === 13194)
                socket.send(JSON.stringify(["OK", event.id, false, "offline"]));
        });
    });
    await refused.goto(await app.locator("#open").getAttribute("href"));
    await refused.locator("#approve").click();
    await refused.getByText("Connection closed").waitFor();
    assert.equal(await refused.locator("#revoke").isVisible(), false);
    await refused.getByText(/Cancel pairing in Skyvault/).waitFor();
    refuse = false;
    await reloadWallet(refused);
    await app.locator("#decline").click();
    await app.getByText("Payout address declined").waitFor();
    await refused.getByText("Skyvault ended the connection").waitFor();
    await refused.close();
    await app.locator("#connect").click();
    await app.locator("#cancel").click();
    await app.locator("#connect:enabled").waitFor();
    console.log("Failed relay announcement, second attempt, decline and cancellation passed");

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
    const again = app.getByRole("button", { name: "Ask the wallet again" });
    // Discards the requester while the real wallet is still reviewing the purchase.
    async function loseReply(balance, answer) {
        await app.locator("#pay").click();
        await lost.getByText("Pay 250 simulated sats?").waitFor();
        await app.reload();
        // The wallet answers reads while its prompt is open.
        await app.getByText(balance, { exact: true }).waitFor();
        await lost.locator(answer).click();
    }
    await app.locator("#accept").click();
    await app.getByText("12,500 sats", { exact: true }).waitFor();
    await loseReply("12,500 sats", "#approve");
    await lost.locator("#receipts summary").click();
    await lost.getByText(/250 sats sent/).waitFor();
    await shot(lost, "receipt");
    assert.equal(await app.locator("#pay").isVisible(), false);
    await shot(app, "missing-reply");
    await reloadWallet(lost);
    // The wallet knows the payment id and answers without a prompt or a second debit.
    await again.click();
    await app.getByText(/Glider purchased/).waitFor();
    await app.getByText("12,250 sats", { exact: true }).waitFor();
    assert.equal(await lost.locator("#receipts details").count(), 1);
    assert.equal(await lost.locator("#approval").isVisible(), false);
    // It repeats a refusal in the same way.
    await loseReply("12,250 sats", "#reject");
    await reloadWallet(lost);
    await again.click();
    await app.getByText(/declined/).waitFor();
    // Lose the next reply too, and let the 30-minute grant expire before asking again.
    await loseReply("12,250 sats", "#reject");
    const checked = app.getByRole("button", { name: "I checked the wallet" });
    await checked.waitFor();
    const requestedAt = await app.locator("#purchase-time").innerText();
    assert.ok(requestedAt);
    await app.clock.setFixedTime(new Date(Date.now() + 31 * 60_000));
    await app.reload();
    await app.getByText("Invalid or expired connection").waitFor();
    assert.equal(await checked.isVisible(), true);
    await shot(app, "expired-purchase");
    await app.reload();
    await app.locator("#connect:enabled").waitFor();
    assert.equal(await checked.isVisible(), true);
    await app.clock.setFixedTime(new Date());
    const replacement = await openWallet();
    await app.locator("#accept").click();
    await app.getByText("12,500 sats", { exact: true }).waitFor();
    assert.equal(await app.locator("#purchase-time").innerText(), requestedAt);
    assert.equal(await app.locator("#pay").isVisible(), false);
    // This wallet does not know the purchase, so it would pay a second time.
    assert.equal(await again.isVisible(), false);
    await checked.click();
    await app.locator("#pay:enabled").waitFor();
    await app.reload();
    await app.locator("#pay:enabled").waitFor();
    assert.equal(await lost.locator("#receipts details").count(), 1);
    assert.equal(await lost.locator("#amount").innerText(), "12,250 sats");
    assert.equal(await lost.locator("#approval").isVisible(), false);
    assert.equal(await replacement.locator("#receipts details").count(), 0);
    console.log("Lost reply, same payment id, grant expiry, fresh pairing and manual check passed");
    await lost.close();
    await replacement.close();
    await app.reload();
    await app.getByRole("button", { name: "Forget connection" }).click();
    await app.getByText(/Disconnected/).waitFor();
    await app.reload();
    await app.locator("#connect:enabled").waitFor();
    const left = await openWallet();
    await app.locator("#accept").click();
    await app.getByText("12,500 sats", { exact: true }).waitFor();
    await app.locator("#disconnect").click();
    await app.getByText(/Disconnected/).waitFor();
    await left.getByText("Skyvault ended the connection").waitFor();
    await left.reload();
    await left.getByText("Skyvault ended the connection").waitFor();
    assert.equal(await left.locator("#revoke").isVisible(), false);

    // The grant ends before the first request of a purchase, so there is nothing to check.
    await openWallet();
    await app.locator("#accept").click();
    await app.getByText("12,500 sats", { exact: true }).waitFor();
    await app.clock.setFixedTime(new Date(Date.now() + 31 * 60_000));
    await app.locator("#pay").click();
    await app.getByText("Connection ended").waitFor();
    assert.equal(await checked.isVisible(), false);
    assert.deepEqual(errors, []);
    console.log(
        "Relay resume after an outage and a wallet reload, address comparison, decline, pass, payment, contract return, revoke, forget and logout passed",
    );
} finally {
    await browser?.close();
    await close();
}
