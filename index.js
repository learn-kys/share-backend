const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { v4: uuidv4 } = require('uuid');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const MAX_BATCH_SIZE = 500 * 1024 * 1024; // 500 MB maximum total size per batch

const app = express();
app.use(cors());

 // Enforce a hard upper bound on total request size before Multer processes uploads.
 // This guards against bandwidth/disk DoS where many individually valid files
 // exceed MAX_BATCH_SIZE in aggregate within a single request. For body-carrying
 // methods we require a valid Content-Length so that this limit cannot be bypassed
 // via chunked/unknown-length uploads.
 app.use((req, res, next) => {
     // Only enforce for requests that are likely to carry a body (e.g. POST/PUT/PATCH)
     const method = req.method && req.method.toUpperCase();
     if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') {
         return next();
     }
     const contentLengthHeader = req.headers['content-length'];
     if (!contentLengthHeader) {
         // Reject requests without Content-Length so MAX_BATCH_SIZE cannot be bypassed
         // using chunked transfer encoding or unknown-length uploads.
         return res.status(411).json({
             error: `Content-Length header is required for upload requests and must not exceed ${MAX_BATCH_SIZE} bytes.`,
         });
     }
     const contentLength = parseInt(contentLengthHeader, 10);
     if (!Number.isFinite(contentLength) || contentLength < 0) {
         // Malformed Content-Length: reject rather than falling through to Multer.
         return res.status(411).json({
             error: `Invalid Content-Length header. A valid Content-Length up to ${MAX_BATCH_SIZE} bytes is required.`,
         });
     }
     if (contentLength > MAX_BATCH_SIZE) {
         return res.status(413).json({
             error: `Request payload too large. Maximum allowed total upload size is ${MAX_BATCH_SIZE} bytes.`,
         });
     }
     return next();
 });

app.use(express.json({ limit: '100kb' }));


// Health check endpoint for Koyeb/Render/Railway
app.get('/health', (req, res) => {
    res.status(200).send('OK');
});

// ---------------------------
// File Upload & Shareable Links
// ---------------------------

const UPLOADS_DIR = path.join(__dirname, 'uploads');
const FILE_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100 MB
const SHARE_CODE_LENGTH = 4;
const SHARE_CODE_SPACE = 10 ** SHARE_CODE_LENGTH;
const SHARE_CODE_EXPIRY_MS = FILE_EXPIRY_MS;
const MAX_SHARE_CODE_ATTEMPTS = 20;
const MAX_TEXT_LENGTH = 10000;

// Ensure uploads directory exists
if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// In-memory metadata store: id -> { originalName, mimeType, filePath, expiresAt }
const uploadedFiles = new Map();
const shareCodes = new Map();
const fileShareCodes = new Map();

function generateShareCode() {
    return String(crypto.randomInt(0, SHARE_CODE_SPACE)).padStart(SHARE_CODE_LENGTH, '0');
}

function removeShareCode(code) {
    const entry = shareCodes.get(code);
    if (!entry) return;
    shareCodes.delete(code);
    if (entry.type === 'file' && entry.fileId) {
        fileShareCodes.delete(entry.fileId);
    }
}

function getShareCodeEntry(code) {
    const entry = shareCodes.get(code);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
        removeShareCode(code);
        return null;
    }
    return entry;
}

function createShareCode(entry) {
    for (let attempt = 0; attempt < MAX_SHARE_CODE_ATTEMPTS; attempt += 1) {
        const code = generateShareCode();
        const existing = shareCodes.get(code);
        if (!existing) {
            shareCodes.set(code, entry);
            if (entry.type === 'file' && entry.fileId) {
                fileShareCodes.set(entry.fileId, code);
            }
            return code;
        }
        if (Date.now() > existing.expiresAt) {
            removeShareCode(code);
            shareCodes.set(code, entry);
            if (entry.type === 'file' && entry.fileId) {
                fileShareCodes.set(entry.fileId, code);
            }
            return code;
        }
    }
    return null;
}

function removeFileShareCode(fileId) {
    const code = fileShareCodes.get(fileId);
    if (!code) return;
    removeShareCode(code);
}

function resolveFileMeta(fileId) {
    const meta = uploadedFiles.get(fileId);
    if (!meta) {
        return { status: 404, error: 'File not found or has expired.' };
    }
    if (Date.now() > meta.expiresAt) {
        fs.unlink(meta.filePath, () => {});
        uploadedFiles.delete(fileId);
        removeFileShareCode(fileId);
        return { status: 410, error: 'File has expired.' };
    }
    if (!fs.existsSync(meta.filePath)) {
        uploadedFiles.delete(fileId);
        removeFileShareCode(fileId);
        return { status: 404, error: 'File not found.' };
    }
    return { meta };
}

// Multer config: store in uploads/ with unique filenames
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS_DIR),
    filename: (req, file, cb) => {
        const uniqueName = uuidv4() + path.extname(file.originalname);
        cb(null, uniqueName);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: MAX_FILE_SIZE }
});

// Upload endpoint
app.post('/upload', upload.single('file'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file provided' });
    }

    const fileId = uuidv4();
    const expiresAt = Date.now() + FILE_EXPIRY_MS;

    uploadedFiles.set(fileId, {
        originalName: req.file.originalname,
        mimeType: req.file.mimetype,
        filePath: req.file.path,
        size: req.file.size,
        expiresAt
    });

    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.headers['x-forwarded-host'] || req.get('host');
    const downloadUrl = `${protocol}://${host}/download/${fileId}`;

    res.json({
        id: fileId,
        url: downloadUrl,
        name: req.file.originalname,
        size: req.file.size,
        expiresIn: '24 hours'
    });
});

// Batch upload endpoint (multiple files)
app.post('/upload-batch', (req, res, next) => {
    upload.array('files', 20)(req, res, (err) => {
        if (err) {
            // Handle Multer-specific errors with clear JSON responses
            if (err instanceof multer.MulterError) {
                // Clean up any files that were already written before the error
                if (Array.isArray(req.files)) {
                    for (const file of req.files) {
                        if (file && file.path) {
                            fs.unlink(file.path, () => {
                                // Ignore cleanup errors; main error response still returned
                            });
                        }
                    }
                }

                let statusCode = 400;
                let message = 'File upload error';

                if (err.code === 'LIMIT_FILE_SIZE') {
                    statusCode = 413;
                    message = `File too large. Maximum allowed size is ${MAX_FILE_SIZE} bytes.`;
                } else if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
                    statusCode = 400;
                    message = 'Too many files uploaded. Maximum allowed is 20 files per request.';
                } else if (err.message) {
                    message = err.message;
                }

                return res.status(statusCode).json({ error: message });
            }

          // Non-Multer errors: return a JSON error response instead of relying on the default HTML handler
             const statusCode = 500;
             const message = err && err.message ? err.message : 'Internal server error during file upload.';
             return res.status(statusCode).json({ error: message });
        }

        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ error: 'No files provided' });
        }

         const totalBytes = req.files.reduce((sum, file) => {
             const size = typeof file.size === 'number' ? file.size : 0;
             return sum + size;
         }, 0);
         if (totalBytes > MAX_BATCH_SIZE) {
             // Clean up uploaded files if batch size exceeds limit
             for (const file of req.files) {
                 if (file && file.path) {
                     fs.unlink(file.path, () => {
                         // Ignore cleanup errors; main error response still returned
                       });
                 }
             }
             return res.status(413).json({
                 error: `Total uploaded file size exceeds limit of ${MAX_BATCH_SIZE} bytes.`,
             });
         }

        const expiresAt = Date.now() + FILE_EXPIRY_MS;
        const protocol = req.headers['x-forwarded-proto'] || req.protocol;
        const host = req.headers['x-forwarded-host'] || req.get('host');
        const fileEntries = [];

        for (const file of req.files) {
            const fileId = uuidv4();
            uploadedFiles.set(fileId, {
                originalName: file.originalname,
                mimeType: file.mimetype,
                filePath: file.path,
                size: file.size,
                expiresAt,
            });
            fileEntries.push({
                id: fileId,
                name: file.originalname,
                size: file.size,
                url: `${protocol}://${host}/download/${fileId}`,
            });
        }

        res.json({
            files: fileEntries,
            totalSize: fileEntries.reduce((s, f) => s + f.size, 0),
            expiresIn: '24 hours',
        });
    });
});

// Share code endpoint for a file
app.post('/share-code/file', (req, res) => {
    const { fileId } = req.body || {};
    if (!fileId || typeof fileId !== 'string') {
        return res.status(400).json({ error: 'fileId is required.' });
    }

    const resolved = resolveFileMeta(fileId);
    if (!resolved.meta) {
        return res.status(resolved.status).json({ error: resolved.error });
    }

    const existingCode = fileShareCodes.get(fileId);
    if (existingCode) {
        const entry = getShareCodeEntry(existingCode);
        if (entry) {
            return res.json({ code: existingCode, expiresIn: '24 hours' });
        }
        fileShareCodes.delete(fileId);
    }

    const code = createShareCode({
        type: 'file',
        fileId,
        expiresAt: Date.now() + SHARE_CODE_EXPIRY_MS,
    });

    if (!code) {
        return res.status(503).json({ error: 'No share codes available. Please retry.' });
    }

    return res.json({ code, expiresIn: '24 hours' });
});

// Share code endpoint for text
app.post('/share-code/text', (req, res) => {
    const { text } = req.body || {};
    if (typeof text !== 'string') {
        return res.status(400).json({ error: 'text is required.' });
    }
    if (!text.trim()) {
        return res.status(400).json({ error: 'text must not be empty.' });
    }
    if (text.length > MAX_TEXT_LENGTH) {
        return res.status(413).json({
            error: `text exceeds the maximum length of ${MAX_TEXT_LENGTH} characters.`,
        });
    }

    const code = createShareCode({
        type: 'text',
        text,
        expiresAt: Date.now() + SHARE_CODE_EXPIRY_MS,
    });

    if (!code) {
        return res.status(503).json({ error: 'No share codes available. Please retry.' });
    }

    return res.json({ code, expiresIn: '24 hours' });
});

// Lookup share code (file or text)
app.get('/share-code/:code', (req, res) => {
    const { code } = req.params;
    if (!/^\d{4}$/.test(code)) {
        return res.status(400).json({ error: 'Invalid share code.' });
    }

    const entry = getShareCodeEntry(code);
    if (!entry) {
        return res.status(404).json({ error: 'Share code not found or expired.' });
    }

    if (entry.type === 'file') {
        const resolved = resolveFileMeta(entry.fileId);
        if (!resolved.meta) {
            removeShareCode(code);
            return res.status(resolved.status).json({ error: resolved.error });
        }
        const protocol = req.headers['x-forwarded-proto'] || req.protocol;
        const host = req.headers['x-forwarded-host'] || req.get('host');
        return res.json({
            type: 'file',
            downloadUrl: `${protocol}://${host}/download/${entry.fileId}`,
            name: resolved.meta.originalName,
            size: resolved.meta.size,
            expiresIn: '24 hours',
        });
    }

    return res.json({ type: 'text', text: entry.text, expiresIn: '24 hours' });
});

// Download endpoint
app.get('/download/:id', (req, res) => {
    const fileId = req.params.id;
    const resolved = resolveFileMeta(fileId);
    if (!resolved.meta) {
        return res.status(resolved.status).send(resolved.error);
    }
    res.download(resolved.meta.filePath, resolved.meta.originalName);
});

// Periodic cleanup of expired files (every 30 minutes)
setInterval(() => {
    const now = Date.now();
    uploadedFiles.forEach((meta, id) => {
        if (now > meta.expiresAt) {
            fs.unlink(meta.filePath, () => {});
            uploadedFiles.delete(id);
            removeFileShareCode(id);
        }
    });
    shareCodes.forEach((entry, code) => {
        if (now > entry.expiresAt) {
            removeShareCode(code);
        }
    });
}, 30 * 60 * 1000);

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// Map to store connected clients
// Key: WebSocket instance
// Value: { id, name, ip, socket }
const clients = new Map();

// Helper functions for names
const ADJECTIVES = ['Cool', 'Happy', 'Brave', 'Smart', 'Swift', 'Silent', 'Mighty', 'Clever', 'Wild', 'Calm'];
const ANIMALS = ['Fox', 'Panda', 'Tiger', 'Eagle', 'Dolphin', 'Wolf', 'Owl', 'Bear', 'Falcon', 'Panther'];

function generateName() {
    const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
    const animal = ANIMALS[Math.floor(Math.random() * ANIMALS.length)];
    return `${adj} ${animal}`;
}

// Extract IP, handling proxies
function getClientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) {
        return forwarded.split(',')[0].trim();
    }
    return req.socket.remoteAddress;
}

// Get all clients with the same IP (same network)
function getPeers(ip, excludeId) {
    const peers = [];
    clients.forEach((client) => {
        if (client.ip === ip && client.id !== excludeId) {
            peers.push({
                id: client.id,
                name: client.name
            });
        }
    });
    return peers;
}

// Send a message to a specific client
function sendToClient(targetId, message) {
    clients.forEach((client) => {
        if (client.id === targetId && client.socket.readyState === WebSocket.OPEN) {
            client.socket.send(JSON.stringify(message));
        }
    });
}

// Broadcast a message to all users on the same network (excluding sender)
function broadcastToNetwork(ip, excludeId, message) {
    clients.forEach((client) => {
        if (client.ip === ip && client.id !== excludeId && client.socket.readyState === WebSocket.OPEN) {
            client.socket.send(JSON.stringify(message));
        }
    });
}

wss.on('connection', (ws, req) => {
    const id = uuidv4();
    const name = generateName();
    const ip = getClientIp(req);

    // Register client
    clients.set(ws, { id, name, ip, socket: ws });

    console.log(`[+] Client connected: ${name} (${id}) from IP: ${ip}`);

    // Send the client their own info and the list of current peers on their network
    ws.send(JSON.stringify({
        type: 'init',
        id: id,
        name: name,
        peers: getPeers(ip, id)
    }));

    // Notify other peers on the network that a new device joined
    broadcastToNetwork(ip, id, {
        type: 'peer-joined',
        peer: { id, name }
    });

    ws.on('message', (messageAsString) => {
        let message;
        try {
            message = JSON.parse(messageAsString);
        } catch (e) {
            console.error('Invalid message format:', e);
            return;
        }

        const sender = clients.get(ws);
        if (!sender) return;

        // Routing WebRTC signaling messages
        switch (message.type) {
            case 'offer':
            case 'answer':
            case 'candidate':
                // The client should provide the target peer's ID
                if (message.target) {
                    sendToClient(message.target, {
                        ...message,
                        sender: sender.id
                    });
                }
                break;
            default:
                console.log('Unknown message type:', message.type);
        }
    });

    ws.on('close', () => {
        const client = clients.get(ws);
        if (client) {
            console.log(`[-] Client disconnected: ${client.name} (${client.id})`);
            clients.delete(ws);

            // Notify others on the network
            broadcastToNetwork(client.ip, client.id, {
                type: 'peer-left',
                peerId: client.id
            });
        }
    });
});

const PORT = process.env.PORT || 3000;

function startServer(port = PORT) {
    return server.listen(port, () => {
        console.log(`Signaling server running on port ${port}`);
    });
}

if (require.main === module && process.env.NODE_ENV !== 'test') {
    startServer();
}

module.exports = { app, server, startServer };
