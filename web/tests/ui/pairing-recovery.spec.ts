import { expect, test } from "@playwright/test";
import {
  encodeReqResMessageSequence,
  ReqResMessageKind,
  SessionAuthErrorCode,
} from "../../src/protocol/wire.ts";

test("a saved machine can pair again after its credentials are rejected", async ({
  page,
}) => {
  const machine = {
    id: "windows-fixture",
    name: "Windows fixture",
    baseUrl: "https://windows.invalid:9012",
    clientId: "fixture-client",
    clientSecret: "expired-fixture",
  };
  const authError = encodeReqResMessageSequence([
    {
      kind: ReqResMessageKind.SessionAuthError,
      authErrorCode: SessionAuthErrorCode.InvalidCredentials,
      message: "Fixture authentication rejected",
    },
  ]);
  await page.addInitScript(
    ({ machine, authError }) => {
      localStorage.setItem("rieul.machines.v1", JSON.stringify([machine]));
      localStorage.setItem("rieul.selected-machine-id.v1", machine.id);
      Object.defineProperty(window, "WebTransport", {
        value: class {
          ready = Promise.resolve();
          closed = new Promise(() => {});
          datagrams = {
            maxDatagramSize: 1200,
            readable: new ReadableStream(),
            writable: new WritableStream(),
          };
          close() {}
          createBidirectionalStream() {
            return {
              writable: new WritableStream(),
              readable: new ReadableStream({
                start(controller) {
                  controller.enqueue(Uint8Array.from(authError));
                  controller.close();
                },
              }),
            };
          }
        },
      });
    },
    { machine, authError: Array.from(authError) },
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Daemon", exact: true }).first().click();
  await expect(page.getByText("Pairing expired or was revoked.")).toBeVisible();
  await page.getByRole("button", { name: "Pair again", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Pair machine" })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => JSON.parse(localStorage.getItem("rieul.machines.v1")!)),
    )
    .toEqual([{ ...machine, clientSecret: undefined }]);
});
