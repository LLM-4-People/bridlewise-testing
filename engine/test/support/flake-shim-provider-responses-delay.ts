/**
 * Reproduce a slow loopback response in the response-ownership test.
 * The real timer is captured before the test installs its own clock.
 */
import { IncomingMessage, Server } from "node:http";

const emit: (this: Server, event: string, ...args: unknown[]) => boolean = Server.prototype.emit;
const delay = setTimeout;

Server.prototype.emit = function delayResponseRequest(event: string, ...args: unknown[]): boolean {
  const request = args[0];
  if (event === "request" && request instanceof IncomingMessage && request.socket.localAddress === "127.0.0.1" &&
      request.method === "POST" && request.url === "/_/https/a.test/v1/responses") {
    // Exceed the original 100 ms operation deadline before the fixture answers.
    delay(() => emit.call(this, event, ...args), 250);
    return true;
  }
  return emit.call(this, event, ...args);
};
