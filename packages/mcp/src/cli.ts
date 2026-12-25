#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { FileIdentityStore, HttpRiskApi, defaultSessionFile } from './api.js';
import { createRiskMcpServer } from './tools.js';

const SERVER_URL = (process.env.RISK_SERVER_URL ?? 'http://localhost:8080').replace(/\/+$/, '');
const api = new HttpRiskApi(SERVER_URL, process.env.RISK_CHARACTERS_KEY || undefined, process.env.RISK_PLAYER_KEY || undefined);
const server = createRiskMcpServer({
  api,
  identities: new FileIdentityStore(SERVER_URL, defaultSessionFile()),
  defaultName: process.env.RISK_PLAYER_NAME ?? 'Agent',
  defaultAgent: process.env.RISK_AGENT || undefined,
  serverLabel: SERVER_URL,
});

await server.connect(new StdioServerTransport());
