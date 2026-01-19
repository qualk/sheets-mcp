import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

interface SheetData {
	[tableId: string]: string[][];
}

interface CacheData {
	sheetId: string;
	timestamp: number;
	data: SheetData;
}

// Global state for indexed sheets
const indexedSheets: SheetData = {};
let serverReady = false;
const CACHE_FILE = "sheets_cache.json";

// Load cached data if available and valid
async function loadCache(sheetId: string): Promise<boolean> {
	try {
		const cacheFile = Bun.file(CACHE_FILE);
		if (!(await cacheFile.exists())) {
			console.log("[Cache] No cache file found");
			return false;
		}

		const cacheData: CacheData = JSON.parse(await cacheFile.text());
		
		// Check if cache is for the same sheet
		if (cacheData.sheetId !== sheetId) {
			console.log("[Cache] Cache is for different sheet, ignoring");
			return false;
		}

		// Load cached data
		Object.assign(indexedSheets, cacheData.data);
		console.log(`[Cache] Loaded ${Object.keys(indexedSheets).length} tables from cache`);
		return true;
	} catch (error) {
		console.error("[Cache] Error loading cache:", error);
		return false;
	}
}

// Save current data to cache
async function saveCache(sheetId: string): Promise<void> {
	try {
		const cacheData: CacheData = {
			sheetId,
			timestamp: Date.now(),
			data: { ...indexedSheets }
		};

		await Bun.write(CACHE_FILE, JSON.stringify(cacheData, null, 2));
		console.log(`[Cache] Saved cache with ${Object.keys(indexedSheets).length} tables`);
	} catch (error) {
		console.error("[Cache] Error saving cache:", error);
	}
}

// Fetch Google Sheet as CSV
async function fetchSheetAsCSV(
	sheetId: string,
	_tabName: string,
	gid: string,
): Promise<string> {
	const url = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}`;
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(`Failed to fetch sheet: ${response.statusText}`);
	}
	return response.text();
}

// Parse CSV to 2D array
function parseCSV(csv: string): string[][] {
	const result: string[][] = [];
	let currentRow: string[] = [];
	let current = "";
	let inQuotes = false;

	for (let i = 0; i < csv.length; i++) {
		const char = csv[i];
		const nextChar = csv[i + 1];

		if (char === '"') {
			if (inQuotes && nextChar === '"') {
				// Escaped quote
				current += '"';
				i++;
			} else {
				// Toggle quote state
				inQuotes = !inQuotes;
			}
		} else if (char === "," && !inQuotes) {
			// Field separator
			currentRow.push(current);
			current = "";
		} else if ((char === "\n" || char === "\r") && !inQuotes) {
			// Row separator
			if (current || currentRow.length > 0) {
				currentRow.push(current);
				current = "";
			}
			if (currentRow.length > 0) {
				result.push(currentRow);
				currentRow = [];
			}
			// Skip \r\n
			if (char === "\r" && nextChar === "\n") {
				i++;
			}
		} else {
			current += char;
		}
	}

	// Push last field and row
	if (current || currentRow.length > 0) {
		currentRow.push(current);
	}
	if (currentRow.length > 0) {
		result.push(currentRow);
	}

	return result;
}

// Index all sheets from the Google Sheet
async function indexSheets(sheetId: string): Promise<void> {
	try {
		console.log(`[Index] Fetching sheet ${sheetId}...`);
		const htmlUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/htmlview`;
		const response = await fetch(htmlUrl);
		if (!response.ok) {
			throw new Error(`Failed to fetch sheet: ${response.statusText}`);
		}

		const html = await response.text();
		console.log(`[Index] HTML fetched, length: ${html.length}`);
		// Extract sheet tabs from items.push({name: "...", gid: "...", ...})
		const pushMatches =
			html.match(/items\.push\({name:\s*"([^"]+)"[^}]*?gid:\s*"([^"]+)"/g) ||
			[];
		console.log(`[Index] Found ${pushMatches.length} tab matches`);

		for (const match of pushMatches) {
			const nameMatch = match.match(/name:\s*"([^"]+)"/);
			const gidMatch = match.match(/gid:\s*"([^"]+)"/);

			if (nameMatch && gidMatch && nameMatch[1] && gidMatch[1]) {
				const tabName = nameMatch[1];
				const gid = gidMatch[1];
				const tableId = `${tabName}`;
				console.log(`[Index] Processing tab: ${tabName} (GID: ${gid})`);

				try {
					const csv = await fetchSheetAsCSV(sheetId, tabName, gid);
					console.log(
						`[Index] CSV fetched for ${tabName}, length: ${csv.length}`,
					);
					indexedSheets[tableId] = parseCSV(csv);
					console.log(
						`[Index] Indexed table: ${tableId} with ${indexedSheets[tableId].length} rows`,
					);
				} catch (error) {
					console.error(`[Index] Failed to index table ${tableId}:`, error);
				}
			}
		}

		console.log(
			`[Index] Completed indexing ${Object.keys(indexedSheets).length} tables`,
		);
	} catch (error) {
		console.error("[Index] Error indexing sheets:", error);
	}
}

// Grep search across tables
function grepSearch(
	query: string,
	tableNames: string[],
): { table: string; row: number; rowData: string[]; col: number; value: string }[] {
	const results: { table: string; row: number; rowData: string[]; col: number; value: string }[] =
		[];
	const regex = new RegExp(query, "i");

	const tablesToSearch =
		tableNames.length > 0
			? tableNames.filter((name) => indexedSheets[name])
			: Object.keys(indexedSheets);

	for (const tableName of tablesToSearch) {
		const data = indexedSheets[tableName];
		if (!data) continue;

		for (let row = 0; row < data.length; row++) {
			const rowData = data[row];
			if (!rowData) continue;
			for (let col = 0; col < rowData.length; col++) {
				const value = rowData[col];
				if (value && regex.test(value)) {
					results.push({ table: tableName, row, rowData, col, value });
				}
			}
		}
	}

	return results;
}

// Initialize MCP server
const server = new McpServer({
	name: "sheets-mcp",
	version: "1.0.0",
});

const grepSchema = z.object({
	query: z.string().describe("Regex query to search for"),
	tables: z
		.array(z.string())
		.optional()
		.describe(
			"Optional list of table names to search. If empty, searches all tables.",
		),
});

const listTablesSchema = z.object({});

const getTableSchema = z.object({
	table: z.string().describe("Name of the table to retrieve"),
});

server.registerTool(
	"grep",
	{
		description:
			"Search across Google Sheet tables using regex. Returns matching cells with their locations.",
		inputSchema: grepSchema,
	},
	async (args): Promise<CallToolResult> => {
		if (!serverReady) {
			return {
				content: [
					{
						type: "text",
						text: "Server is still initializing. Please try again.",
					},
				],
			};
		}

		const query = args.query;
		const tables = args.tables || [];

		if (!query) {
			return {
				content: [
					{
						type: "text",
						text: "Query parameter is required",
					},
				],
			};
		}

		try {
			const results = grepSearch(query, tables);
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							matches: results.length,
							results: results.map((r) => ({
								table: r.table,
								row: r.row,
								col: r.col,
								value: r.value,
								rowData: r.rowData,
							})),
						}, null, 2),
					},
				],
			};
		} catch (error) {
			return {
				content: [
					{
						type: "text",
						text: `Error during grep: ${error}`,
					},
				],
			};
		}
	},
);

	server.registerTool(
		"list_tables",
		{
			description: "List all indexed tables in the Google Sheet",
			inputSchema: listTablesSchema,
		},
		async (): Promise<CallToolResult> => {
			const tables = Object.keys(indexedSheets);
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								tables: tables,
								count: tables.length,
							},
							null,
							2,
						),
					},
				],
			};
		},
	);server.registerTool(
	"index_sheets",
	{
		description: "Re-index all sheets from the Google Sheet",
		inputSchema: z.object({}),
	},
	async (): Promise<CallToolResult> => {
		const sheetID = process.env.SHEET_ID;
		if (!sheetID) {
			return {
				content: [
					{
						type: "text",
						text: "SHEET_ID environment variable not set",
					},
				],
			};
		}

		try {
			await indexSheets(sheetID);
			// Save updated data to cache
			await saveCache(sheetID);
			const tables = Object.keys(indexedSheets);
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								success: true,
								tablesIndexed: tables.length,
								tables: tables,
							},
							null,
							2,
						),
					},
				],
			};
		} catch (error) {
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								success: false,
								error: String(error),
							},
							null,
							2,
						),
					},
				],
			};
		}
	},
);

server.registerTool(
	"get_table",
	{
		description: "Get the contents of a specific table",
		inputSchema: getTableSchema,
	},
	async (args): Promise<CallToolResult> => {
		const tableName = args.table;
		if (!tableName || !indexedSheets[tableName]) {
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								error: `Table "${tableName}" not found`,
							},
							null,
							2,
						),
					},
				],
			};
		}

		const data = indexedSheets[tableName];
		return {
			content: [
				{
					type: "text",
					text: JSON.stringify(
						{
							table: tableName,
							rows: data.length,
							data: data,
						},
						null,
						2,
					),
				},
			],
		};
	},
);

// Start server with Bun
async function main() {
	const sheetID = process.env.SHEET_ID;
	if (!sheetID) {
		console.error("Error: SHEET_ID environment variable not set");
		process.exit(1);
	}

	console.log(`[Server] Initializing with sheet ID: ${sheetID}`);

	// Try to load from cache first
	const cacheLoaded = await loadCache(sheetID);
	
	if (!cacheLoaded) {
		// Index sheets on startup if no valid cache
		await indexSheets(sheetID);
		// Save the fresh data to cache
		await saveCache(sheetID);
	}
	
	serverReady = true;

	// Session storage for stateful connections
	const sessions: {
		[sessionId: string]: WebStandardStreamableHTTPServerTransport;
	} = {};

	const handler = async (req: Request): Promise<Response> => {
		const url = new URL(req.url);
		const sessionId = req.headers.get("mcp-session-id");

		// Initialize new connection
		if (req.method === "POST" && url.pathname === "/mcp") {
			const sid = sessionId || Bun.randomUUIDv7();
			let transport = sessions[sid];

			if (!transport) {
				transport = new WebStandardStreamableHTTPServerTransport();
				sessions[sid] = transport;
				await server.connect(transport);
			}

			const response = await transport.handleRequest(req);
			return response;
		}

		// Streamable HTTP stream
		if (req.method === "GET" && url.pathname === "/mcp") {
			if (!sessionId || !sessions[sessionId]) {
				return new Response("Invalid session ID", { status: 400 });
			}

			const transport = sessions[sessionId];
			const response = await transport.handleRequest(req);
			return response;
		}

		// Health check
		if (req.method === "GET" && url.pathname === "/health") {
			return new Response(JSON.stringify({ status: "ok" }), {
				headers: { "Content-Type": "application/json" },
			});
		}

		return new Response("Not Found", { status: 404 });
	};

	const port = 3000;
	console.log(`[Server] Starting MCP server on port ${port}`);

	Bun.serve({
		port,
		fetch: handler,
	});
}

main().catch(console.error);
