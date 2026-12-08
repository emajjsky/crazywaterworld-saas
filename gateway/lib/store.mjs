import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const inviteDigest = code => crypto.createHash('sha256').update(code).digest('hex');
export const INVITE_CODE_PATTERN = /^[a-zA-Z0-9_-]{2,64}$/;

export function createStore(platformDir) {
  fs.mkdirSync(platformDir, { recursive: true });
  const usersPath = path.join(platformDir, 'users.json');
  const sessionsPath = path.join(platformDir, 'sessions.json');

  function readJson(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return fallback;
      throw error;
    }
  }

  function writeJson(file, value) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
  }

  const users = readJson(usersPath, { version: 1, users: [] });
  users.invites ??= [];
  const sessions = readJson(sessionsPath, { version: 1, sessions: {} });

  function saveUsers() {
    writeJson(usersPath, users);
  }
  function saveSessions() {
    writeJson(sessionsPath, sessions);
  }

  function saveRegistration(nextUsers, nextInvites = users.invites) {
    writeJson(usersPath, { ...users, users: nextUsers, invites: nextInvites });
    users.users = nextUsers;
    users.invites = nextInvites;
  }

  function checkUsername(username) {
    if (users.users.some(user => user.username === username)) {
      throw Object.assign(new Error('用户名已存在'), { code: 'DUPLICATE_NAME' });
    }
  }

  function inviteSummary({ digest, ...invite }) {
    return invite;
  }

  return {
    usersPath,
    allUsers: () => users.users,
    gameUsers: () => users.users.filter((u) => u.role === 'user'),
    findUser: (id) => users.users.find((u) => u.id === id) ?? null,
    findByName: (username) => users.users.find((u) => u.username === username) ?? null,
    addUser(user) {
      checkUsername(user.username);
      saveRegistration([...users.users, user]);
      return user;
    },
    listInvites: () => users.invites.map(inviteSummary),
    createInvite(fields, requestedCode = null) {
      const code = requestedCode === null ? crypto.randomBytes(18).toString('base64url') : requestedCode.trim();
      if (users.invites.some(invite => invite.code?.toLowerCase() === code.toLowerCase()
        || invite.digest === inviteDigest(code) || invite.digest === inviteDigest(code.toLowerCase()))) {
        throw Object.assign(new Error('这个邀请码已经存在'), { code: 'DUPLICATE_INVITE' });
      }
      const custom = requestedCode !== null;
      const invite = { ...fields, id: crypto.randomUUID(), code, caseInsensitive: custom,
        digest: inviteDigest(custom ? code.toLowerCase() : code), uses: 0, enabled: true };
      saveRegistration(users.users, [invite, ...users.invites]);
      return { ...inviteSummary(invite), code };
    },
    updateInvite(id, patch) {
      const invite = users.invites.find(row => row.id === id);
      if (!invite) return null;
      if (typeof patch.code === 'string') {
        const code = patch.code.trim();
        if (users.invites.some(row => row !== invite && (row.code?.toLowerCase() === code.toLowerCase()
          || row.digest === inviteDigest(code) || row.digest === inviteDigest(code.toLowerCase())))) {
          throw Object.assign(new Error('这个邀请码已经存在'), { code: 'DUPLICATE_INVITE' });
        }
        const caseInsensitive = patch.caseInsensitive ?? (code === invite.code ? Boolean(invite.caseInsensitive) : true);
        patch = { ...patch, code, caseInsensitive, digest: inviteDigest(caseInsensitive ? code.toLowerCase() : code) };
      }
      const next = { ...invite, ...patch };
      saveRegistration(users.users, users.invites.map(row => row === invite ? next : row));
      return inviteSummary(next);
    },
    registerUser(user, code, now = Date.now()) {
      const invite = users.invites.find(row => row.caseInsensitive
        ? row.digest === inviteDigest(String(code).toLowerCase())
        : row.digest === inviteDigest(code));
      if (!invite?.enabled || invite.uses >= invite.maxUses || (invite.expiresAt != null && invite.expiresAt <= now)) {
        throw Object.assign(new Error('邀请码无效、已过期或次数已用完'), { code: 'INVALID_INVITE' });
      }
      checkUsername(user.username);
      user.availableDays = invite.days;
      user.accountQuotas = {};
      saveRegistration([...users.users, { ...user, inviteId: invite.id }],
        users.invites.map(row => row === invite ? { ...row, uses: row.uses + 1 } : row));
      return user;
    },
    updateUser(id, patch) {
      const user = users.users.find((u) => u.id === id);
      if (!user) return null;
      const next = { ...user, ...patch };
      writeJson(usersPath, { ...users, users: users.users.map(row => row === user ? next : row) });
      Object.assign(user, patch);
      return user;
    },
    removeUser(id) {
      const index = users.users.findIndex((u) => u.id === id);
      if (index < 0) return false;
      users.users.splice(index, 1);
      for (const [token, session] of Object.entries(sessions.sessions)) {
        if (session.uid === id) delete sessions.sessions[token];
      }
      saveUsers();
      saveSessions();
      return true;
    },
    newId: () => crypto.randomUUID(),
    getSession: (token) => sessions.sessions[token] ?? null,
    putSession(token, session) {
      sessions.sessions[token] = session;
      saveSessions();
    },
    dropSession(token) {
      delete sessions.sessions[token];
      saveSessions();
    },
    dropUserSessions(uid) {
      for (const [token, session] of Object.entries(sessions.sessions)) {
        if (session.uid === uid) delete sessions.sessions[token];
      }
      saveSessions();
    },
    pruneSessions(now = Date.now()) {
      let changed = false;
      for (const [token, session] of Object.entries(sessions.sessions)) {
        if (session.expiresAt <= now) {
          delete sessions.sessions[token];
          changed = true;
        }
      }
      if (changed) saveSessions();
    },
  };
}
