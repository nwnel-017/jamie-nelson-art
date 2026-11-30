import { createServer } from 'node:http';
createServer((_req, res) => res.end('<!doctype html><title>Budget acceptance browser</title><h1>Budget acceptance browser</h1>')).listen(3010, '0.0.0.0');
