// Consult: its constants and small helpers.
import crypto from 'node:crypto'
import fs from 'node:fs/promises'

export const NL = String.fromCharCode(10)

export const SEAT_INSTRUCTIONS = 'You are a read-only consultant. You may read files and run commands that only read; you change nothing outside your scratch directory, start no service and reach no remote host. Your whole reply is the JSON object the task asks for, preceded by at most a few sentences.'

export const sha = (text) => crypto.createHash('sha256').update(text).digest('hex')

export const readJson = (file) => fs.readFile(file, 'utf8').then(JSON.parse, (error) => { if (error.code === 'ENOENT') return null; throw error })
