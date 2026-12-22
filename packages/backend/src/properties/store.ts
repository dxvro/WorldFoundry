import path from 'node:path';
import { readServerFile, writeServerFile } from '../lib/server-files.js';
import { rethrowFsError } from '../mods/fs-errors.js';
import { decodeProperties, PropertiesDocument } from './parser.js';

export const PROPERTIES_FILE = 'server.properties';

export interface LoadedProperties {
  doc: PropertiesDocument;
  exists: boolean;
}

export async function loadProperties(serverDir: string): Promise<LoadedProperties> {
  try {
    const { text, encoding } = decodeProperties(await readServerFile(serverDir, path.join(serverDir, PROPERTIES_FILE)));
    return { doc: PropertiesDocument.parse(text, encoding), exists: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { doc: PropertiesDocument.empty(), exists: false };
    rethrowFsError(error, PROPERTIES_FILE);
  }
}

export async function saveProperties(serverDir: string, doc: PropertiesDocument): Promise<void> {
  try {
    await writeServerFile(serverDir, path.join(serverDir, PROPERTIES_FILE), Buffer.from(doc.serialize(), doc.encoding));
  } catch (error) {
    rethrowFsError(error, PROPERTIES_FILE);
  }
}
