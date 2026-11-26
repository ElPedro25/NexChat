const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const http = require('http').createServer(app);
const io = require('socket.io')(http, {
  maxHttpBufferSize: 10e6 // Limite de 10MB para fotos e imagens no chat
});

app.use(express.json({ limit: '10mb' }));

// --- PERSISTÊNCIA EM ARQUIVO JSON NATIVO ---
const DB_FILE = path.join(__dirname, 'dados.json');

function carregarDados() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const conteudo = fs.readFileSync(DB_FILE, 'utf-8');
      return JSON.parse(conteudo);
    }
  } catch (err) {
    console.error('Erro ao ler dados.json, iniciando base limpa:', err);
  }
  return {
    users: [],
    rooms: ['geral', 'off-topic', 'jogos'],
    messages: [],
    privateMessages: []
  };
}

let db = carregarDados();

function salvarDados() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
  } catch (err) {
    console.error('Erro ao salvar dados.json:', err);
  }
}

function hashSenha(senha) {
  return crypto.createHash('sha256').update(senha).digest('hex');
}

function gerarChaveDM(userA, userB) {
  return [userA.toLowerCase(), userB.toLowerCase()].sort().join('::');
}

// --- ROTAS HTTP ---
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.post('/api/register', (req, res) => {
  const username = (req.body.username || '').trim().slice(0, 25);
  const password = (req.body.password || '').trim();

  if (username.length < 3) {
    return res.status(400).json({ error: 'O usuário deve ter pelo menos 3 caracteres.' });
  }
  if (password.length < 4) {
    return res.status(400).json({ error: 'A senha deve ter pelo menos 4 caracteres.' });
  }

  const existe = db.users.find((u) => u.username.toLowerCase() === username.toLowerCase());
  if (existe) {
    return res.status(400).json({ error: 'Este nome de usuário já está em uso.' });
  }

  const novoUsuario = {
    username,
    passwordHash: hashSenha(password),
    avatar: null
  };

  db.users.push(novoUsuario);
  salvarDados();

  res.json({ username: novoUsuario.username, avatar: novoUsuario.avatar });
});

app.post('/api/login', (req, res) => {
  const username = (req.body.username || '').trim();
  const password = (req.body.password || '').trim();

  const usuario = db.users.find(
    (u) => u.username.toLowerCase() === username.toLowerCase() && u.passwordHash === hashSenha(password)
  );

  if (!usuario) {
    return res.status(401).json({ error: 'Usuário ou senha incorretos.' });
  }

  res.json({ username: usuario.username, avatar: usuario.avatar });
});

// --- TEMPO REAL COM SOCKET.IO ---
const onlineSockets = new Map();

function broadcastUsers() {
  const unicos = new Map();
  onlineSockets.forEach((u) => unicos.set(u.nome.toLowerCase(), u));
  io.emit('update users', Array.from(unicos.values()));
}

function broadcastRooms() {
  io.emit('update rooms', db.rooms);
}

io.on('connection', (socket) => {
  socket.emit('update rooms', db.rooms);

  socket.on('authenticate', ({ username }) => {
    const dbUser = db.users.find((u) => u.username.toLowerCase() === (username || '').toLowerCase());
    if (!dbUser) {
      return socket.emit('auth error', 'Sessão inválida. Faça login novamente.');
    }

    const defaultRoom = 'geral';
    onlineSockets.set(socket.id, {
      id: socket.id,
      nome: dbUser.username,
      avatar: dbUser.avatar,
      currentRoom: defaultRoom
    });

    socket.join(defaultRoom);
    broadcastUsers();

    const historicoSala = db.messages.filter((m) => m.room === defaultRoom).slice(-100);
    const historicoDMs = db.privateMessages.filter(
      (m) =>
        m.senderName.toLowerCase() === dbUser.username.toLowerCase() ||
        m.recipientName.toLowerCase() === dbUser.username.toLowerCase()
    );

    socket.emit('load history', { room: defaultRoom, messages: historicoSala, dms: historicoDMs });
    io.to(defaultRoom).emit('system message', {
      room: defaultRoom,
      texto: `${dbUser.username} entrou no chat.`
    });
  });

  socket.on('update avatar', (avatarBase64) => {
    const onlineUser = onlineSockets.get(socket.id);
    if (!onlineUser) return;

    const dbUser = db.users.find((u) => u.username === onlineUser.nome);
    if (dbUser) {
      dbUser.avatar = avatarBase64;
      salvarDados();
    }

    onlineSockets.forEach((u) => {
      if (u.nome === onlineUser.nome) u.avatar = avatarBase64;
    });
    broadcastUsers();
  });

  socket.on('join room', (newRoom) => {
    const user = onlineSockets.get(socket.id);
    if (!user || !db.rooms.includes(newRoom)) return;

    if (user.currentRoom !== newRoom) {
      const oldRoom = user.currentRoom;
      socket.leave(oldRoom);
      io.to(oldRoom).emit('system message', { room: oldRoom, texto: `${user.nome} saiu da sala.` });

      user.currentRoom = newRoom;
      socket.join(newRoom);
      io.to(newRoom).emit('system message', { room: newRoom, texto: `${user.nome} entrou na sala.` });
      broadcastUsers();
    }

    const historicoSala = db.messages.filter((m) => m.room === newRoom).slice(-100);
    socket.emit('room history', { room: newRoom, messages: historicoSala });
  });

  socket.on('create room', (roomName) => {
    const formatted = (roomName || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-_]/g, '-')
      .replace(/-+/g, '-')
      .slice(0, 20);

    if (!formatted || formatted.length < 2) {
      return socket.emit('chat error', 'O nome da sala deve ter pelo menos 2 caracteres.');
    }
    if (db.rooms.includes(formatted)) {
      return socket.emit('chat error', `A sala #${formatted} já existe.`);
    }

    db.rooms.push(formatted);
    salvarDados();
    broadcastRooms();
  });

  // Enviar mensagem pública (texto e/ou imagem)
  socket.on('chat message', ({ id, mensagem, imagem, hora }) => {
    const user = onlineSockets.get(socket.id);
    if (!user) return socket.emit('chat error', 'Você precisa estar logado.');

    const cleanMsg = (mensagem || '').trim().slice(0, 500);
    const cleanImg = typeof imagem === 'string' && imagem.startsWith('data:image/') ? imagem : null;

    if (!cleanMsg && !cleanImg) return;

    const novaMsg = {
      id,
      room: user.currentRoom,
      senderName: user.nome,
      senderAvatar: user.avatar,
      mensagem: cleanMsg,
      imagem: cleanImg,
      hora,
      editado: false
    };

    db.messages.push(novaMsg);
    salvarDados();

    io.to(user.currentRoom).emit('chat message', novaMsg);
  });

  // Enviar mensagem privada (texto e/ou imagem)
  socket.on('private message', ({ recipientName, id, mensagem, imagem, hora }) => {
    const sender = onlineSockets.get(socket.id);
    if (!sender) return;

    const cleanMsg = (mensagem || '').trim().slice(0, 500);
    const cleanImg = typeof imagem === 'string' && imagem.startsWith('data:image/') ? imagem : null;

    if (!cleanMsg && !cleanImg) return;

    const novaDM = {
      id,
      dmKey: gerarChaveDM(sender.nome, recipientName),
      senderName: sender.nome,
      senderAvatar: sender.avatar,
      recipientName,
      mensagem: cleanMsg,
      imagem: cleanImg,
      hora,
      editado: false
    };

    db.privateMessages.push(novaDM);
    salvarDados();

    onlineSockets.forEach((u, sId) => {
      if (
        u.nome.toLowerCase() === sender.nome.toLowerCase() ||
        u.nome.toLowerCase() === recipientName.toLowerCase()
      ) {
        io.to(sId).emit('private message', novaDM);
      }
    });
  });

  socket.on('edit message', ({ id, novoTexto, isPrivate }) => {
    const user = onlineSockets.get(socket.id);
    const cleanText = (novoTexto || '').trim().slice(0, 500);
    if (!user || !cleanText) return;

    if (isPrivate) {
      const msg = db.privateMessages.find((m) => m.id === id && m.senderName === user.nome);
      if (msg) {
        msg.mensagem = cleanText;
        msg.editado = true;
        salvarDados();
        io.emit('edit message', { id, novoTexto: cleanText, isPrivate: true });
      }
    } else {
      const msg = db.messages.find((m) => m.id === id && m.senderName === user.nome);
      if (msg) {
        msg.mensagem = cleanText;
        msg.editado = true;
        salvarDados();
        io.to(msg.room).emit('edit message', { id, novoTexto: cleanText, isPrivate: false });
      }
    }
  });

  socket.on('delete message', ({ id, isPrivate }) => {
    const user = onlineSockets.get(socket.id);
    if (!user) return;

    if (isPrivate) {
      const idx = db.privateMessages.findIndex((m) => m.id === id && m.senderName === user.nome);
      if (idx !== -1) {
        db.privateMessages.splice(idx, 1);
        salvarDados();
        io.emit('delete message', { id, isPrivate: true });
      }
    } else {
      const idx = db.messages.findIndex((m) => m.id === id && m.senderName === user.nome);
      if (idx !== -1) {
        const room = db.messages[idx].room;
        db.messages.splice(idx, 1);
        salvarDados();
        io.to(room).emit('delete message', { id, isPrivate: false });
      }
    }
  });

  socket.on('disconnect', () => {
    const user = onlineSockets.get(socket.id);
    if (user) {
      onlineSockets.delete(socket.id);
      io.to(user.currentRoom).emit('system message', {
        room: user.currentRoom,
        texto: `${user.nome} saiu do chat.`
      });
      broadcastUsers();
    }
  });
});

const PORT = process.env.PORT || 3000;
http.listen(PORT, () => {
  console.log(`Servidor rodando na porta ${PORT}`);
});