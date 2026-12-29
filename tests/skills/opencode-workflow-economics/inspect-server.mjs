import {createServer} from "node:http";

export async function startInspectServer(messages = []) {
    const session = {id: "inspect-session", title: "fixture-title", parentID: null, time: {created: 1, updated: 2}};
    const server = createServer((request, response) => {
        const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
        let payload;
        if (pathname.endsWith("/children")) { payload = {children: []}; }
        else if (pathname.endsWith("/message")) { payload = {messages}; }
        else if (pathname.includes("/session/inspect-session")) { payload = session; }
        else if (pathname.startsWith("/session")) { payload = {sessions: [session]}; }
        else {
            response.writeHead(404);
            response.end();
            return;
        }
        response.writeHead(200, {"content-type": "application/json"});
        response.end(JSON.stringify(payload));
    });
    await new Promise((resolvePromise, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolvePromise);
    });
    return {
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((resolvePromise, reject) => server.close((error) => error ? reject(error) : resolvePromise())),
    };
}
