const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 2.5e7 // 25MB عشان الصور والفيديوهات والفويسات
});

// 🔒 كود دخول الشلة (غيره للي يعجبك، أو خليه فاضي '' عشان تلغيه)
const GROUP_CODE = '1234';

// إنشاء فولدر لحفظ الحسابات والرسايل
const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const MESSAGES_FILE = path.join(DATA_DIR, 'messages.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);
if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, '[]');
if (!fs.existsSync(MESSAGES_FILE)) fs.writeFileSync(MESSAGES_FILE, '[]');

let users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
let messages = JSON.parse(fs.readFileSync(MESSAGES_FILE, 'utf8'));

function saveUsers() {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}
function saveMessages() {
  // نحتفظ بآخر 200 رسالة عشان السيرفر يفضل سريع
  if (messages.length > 200) messages = messages.slice(-200);
  fs.writeFileSync(MESSAGES_FILE, JSON.stringify(messages));
}

function hashPassword(password) {
  const salt = crypto.randomBytes(8).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  const [salt, key] = stored.split(':');
  const hash = crypto.scryptSync(password, salt, 32).toString('hex');
  return key === hash;
}

app.use(express.json({ limit: '10mb' }));
app.use(express.static('public'));

// === تسجيل حساب جديد ===
app.post('/api/register', (req, res) => {
  const { username, password, avatar, groupCode } = req.body;
  if (GROUP_CODE && groupCode !== GROUP_CODE) {
    return res.status(403).json({ error: 'كود الشلة غلط!' });
  }
  const cleanName = (username || '').trim();
  if (!cleanName || cleanName.length < 2) {
    return res.status(400).json({ error: 'الاسم قصير جداً' });
  }
  if (!password || password.length < 4) {
    return res.status(400).json({ error: 'الباسورد لازم 4 حروف/أرقام على الأقل' });
  }
  if (users.find(u => u.username.toLowerCase() === cleanName.toLowerCase())) {
    return res.status(400).json({ error: 'الاسم ده مستخدم قبل كده، اختار اسم تاني' });
  }

  const newUser = {
    username: cleanName,
    password: hashPassword(password),
    avatar: avatar || '😎'
  };
  users.push(newUser);
  saveUsers();

  res.json({ ok: true, user: { username: newUser.username, avatar: newUser.avatar } });
});

// === تسجيل الدخول ===
app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  const user = users.find(u => u.username.toLowerCase() === (username || '').trim().toLowerCase());
  if (!user || !verifyPassword(password || '', user.password)) {
    return res.status(401).json({ error: 'الاسم أو الباسورد غلط' });
  }
  res.json({ ok: true, user: { username: user.username, avatar: user.avatar } });
});

// تتبع المتصلين حالياً: socketId -> { username, avatar }
const onlineUsers = new Map();

function broadcastOnline() {
  const list = Array.from(onlineUsers.entries()).map(([id, u]) => ({ id, ...u }));
  io.emit('online users', list);
}

io.on('connection', (socket) => {
  socket.on('join', (user) => {
    const saved = users.find(u => u.username === user.username);
    if (!saved) return;
    socket.user = { username: saved.username, avatar: saved.avatar };
    onlineUsers.set(socket.id, socket.user);

    // إرسال الرسائل المحفوظة للمستخدم الجديد
    socket.emit('chat history', messages);
    io.emit('system message', `🎉 ${saved.username} دخل الشات`);
    broadcastOnline();
  });

  // تحديث الأفاتار
  socket.on('update avatar', (avatar) => {
    if (!socket.user) return;
    const saved = users.find(u => u.username === socket.user.username);
    if (saved) {
      saved.avatar = avatar;
      saveUsers();
    }
    socket.user.avatar = avatar;
    onlineUsers.set(socket.id, socket.user);
    broadcastOnline();
  });

  // إرسال رسالة (نص / فويس / صورة / فيديو)
  socket.on('chat message', (data) => {
    if (!socket.user) return;
    const msg = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      user: socket.user.username,
      avatar: socket.user.avatar,
      type: data.type || 'text', // text | voice | image | video
      content: data.content,
      replyTo: data.replyTo || null,
      reactions: {}, // { '❤️': ['أحمد'] }
      time: new Date().toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })
    };
    messages.push(msg);
    saveMessages();
    io.emit('chat message', msg);
  });

  // ريأكشن إيموجي على رسالة
  socket.on('react', ({ msgId, emoji }) => {
    if (!socket.user) return;
    const msg = messages.find(m => m.id === msgId);
    if (!msg) return;
    if (!msg.reactions) msg.reactions = {};
    if (!msg.reactions[emoji]) msg.reactions[emoji] = [];

    const idx = msg.reactions[emoji].indexOf(socket.user.username);
    if (idx === -1) msg.reactions[emoji].push(socket.user.username);
    else msg.reactions[emoji].splice(idx, 1);
    if (msg.reactions[emoji].length === 0) delete msg.reactions[emoji];

    saveMessages();
    io.emit('update reactions', { msgId, reactions: msg.reactions });
  });

  // جاري الكتابة
  socket.on('typing', (isTyping) => {
    if (!socket.user) return;
    socket.broadcast.emit('typing', { user: socket.user.username, isTyping });
  });

  // === إشارات مكالمات الصوت والفيديو (WebRTC) ===
  socket.on('call-offer', ({ to, offer, callType }) => {
    if (!socket.user) return;
    io.to(to).emit('call-offer', {
      from: socket.id,
      user: socket.user,
      offer,
      callType
    });
  });

  socket.on('call-answer', ({ to, answer }) => {
    io.to(to).emit('call-answer', { from: socket.id, answer });
  });

  socket.on('ice-candidate', ({ to, candidate }) => {
    io.to(to).emit('ice-candidate', { from: socket.id, candidate });
  });

  socket.on('call-end', ({ to }) => {
    if (to) io.to(to).emit('call-end', { from: socket.id });
  });

  socket.on('disconnect', () => {
    if (socket.user) {
      io.emit('system message', `👋 ${socket.user.username} خرج من الشات`);
      onlineUsers.delete(socket.id);
      broadcastOnline();
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`الشات شغال على الرابط: http://localhost:${PORT}`);
});
