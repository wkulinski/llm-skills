// Synthetic rows only. The label is split here to simulate the MCP wire format.
export function leaderboardMessage(entries) {
    const rows = entries.map(({label, totalPoints}, index) => {
        const [model, harness] = label.split(" — ");
        const [, name, effort] = model.match(/^(.+?)\s*\(([^)]+)\)$/u) ?? [];
        return {rank: index + 1, model, model_name: name ?? model, effort_level: effort ?? null, harness, total_score: totalPoints};
    });
    return {jsonrpc: "2.0", id: 1, result: {isError: false, structuredContent: {
        total_rows: rows.length, returned_rows: rows.length, rows,
    }}};
}

export function leaderboardResponse(rows) {
    return Response.json(leaderboardMessage(rows));
}
