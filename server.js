const express = require('express');
const { Pool } = require('pg');
const path = require('path');
const { EdgeTTS } = require('@andresaya/edge-tts');
const multer = require('multer');

// Serviço de clonagem de voz (XTTS-v2) — gratuito, no Hugging Face Spaces.
// Sem essas variáveis a clonagem fica indisponível, mas o app continua
// funcionando com as vozes neurais (Edge TTS).
const XTTS_URL = (process.env.XTTS_URL || '').trim().replace(/\/+$/, '');
const XTTS_KEY = (process.env.XTTS_KEY || '').trim();
const XTTS_CONFIGURADO = Boolean(XTTS_URL);

// Upload de áudio para clonagem: em memória, até 10 MB, só audio/*.
const uploadAudio = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('audio/')) cb(null, true);
    else cb(new Error('O arquivo precisa ser um áudio (WAV ou MP3).'));
  },
});

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error('DATABASE_URL não configurada. Defina a variável de ambiente no Vercel antes do redeploy.');
}

const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: { rejectUnauthorized: false }
    })
  : null;

function bancoIndisponivel(res, mensagem = 'Banco de dados indisponível.') {
  return res.status(500).json({ sucesso: false, mensagem });
}

// Vozes neurais pt-BR (Microsoft Edge TTS) já incluídas no projeto.
// Servem também como fallback quando o banco não está configurado,
// para o app nunca ficar sem voz de locução.
const VOZES_PADRAO = [
  { nome: 'Francisca (feminina)', voice_id: 'pt-BR-FranciscaNeural', genero: 'feminina', descricao: 'Voz feminina de locução, clara e natural.', padrao: true },
  { nome: 'Antônio (masculino)', voice_id: 'pt-BR-AntonioNeural', genero: 'masculina', descricao: 'Voz masculina de locução, grave e natural.', padrao: true },
  { nome: 'Brenda (feminina)', voice_id: 'pt-BR-BrendaNeural', genero: 'feminina', descricao: 'Voz feminina de locução, jovem e natural.', padrao: true },
  { nome: 'Donato (masculino)', voice_id: 'pt-BR-DonatoNeural', genero: 'masculina', descricao: 'Voz masculina de locução, firme e natural.', padrao: true },
];

// Vozes antigas do seletor (speechSynthesis do navegador) mapeadas
// para as vozes neurais equivalentes.
const MAPA_VOZES_ANTIGAS = {
  feminina: 'pt-BR-FranciscaNeural',
  masculina: 'pt-BR-AntonioNeural',
};

function mapearVozAntiga(voz) {
  if (!voz) return null;
  return MAPA_VOZES_ANTIGAS[String(voz).trim().toLowerCase()] || null;
}

// Slug seguro para o voice_id de uma voz clonada (ex.: "Voz do Paulo" -> "voz-do-paulo").
function gerarSlug(nome) {
  const slug = String(nome || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'voz-clonada';
}

function xttsNaoConfigurado(res) {
  return res.status(503).json({
    sucesso: false,
    mensagem: 'Clonagem de voz não configurada. Configure o serviço XTTS gratuito (XTTS_URL e XTTS_KEY) — veja o LEIA-ME-VOZES.md.',
    xtts_nao_configurado: true,
  });
}

// Chama o serviço XTTS com timeout; devolve { ok, status, body, texto }.
// Não deixa a requisição travar esperando um Space que está dormindo.
async function chamarXTTS(caminho, opcoes) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  try {
    const resp = await fetch(`${XTTS_URL}${caminho}`, { ...opcoes, signal: controller.signal });
    return { ok: resp.ok, status: resp.status, resp };
  } catch (error) {
    if (error && error.name === 'AbortError') {
      const e = new Error('O serviço de clonagem demorou demais para responder (pode estar acordando). Tente novamente em 1 minuto.');
      e.timeout = true;
      throw e;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// Garante o esquema da tabela vozes (tabela + colunas origem/xtts_id).
// A inicialização do módulo é fire-and-forget e o Vercel serverless não
// garante que ela termine antes da primeira requisição — por isso cada
// endpoint de voz aguarda esta função antes de tocar na tabela.
// A promise é compartilhada entre requisições concorrentes; se falhar,
// é descartada para a próxima requisição tentar de novo.
let garantirVozesPromise = null;

async function garantirVozes() {
  if (!pool) return; // sem banco, é no-op
  if (!garantirVozesPromise) {
    garantirVozesPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS vozes (
          id SERIAL PRIMARY KEY,
          nome VARCHAR(100) NOT NULL,
          voice_id VARCHAR(100) UNIQUE NOT NULL,
          genero VARCHAR(20),
          descricao TEXT,
          padrao BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
      `);

      // Bancos já criados antes da clonagem ganham as colunas novas.
      await pool.query(`ALTER TABLE vozes ADD COLUMN IF NOT EXISTS origem VARCHAR(20) NOT NULL DEFAULT 'edge'`);
      await pool.query(`ALTER TABLE vozes ADD COLUMN IF NOT EXISTS xtts_id VARCHAR(150)`);
      console.log('Tabela vozes garantida (origem/xtts_id).');
    })().catch((err) => {
      garantirVozesPromise = null;
      console.error('Erro ao garantir tabela vozes:', err);
      // Não propaga: o endpoint segue e qualquer erro de banco
      // aparece no tratamento de sempre.
    });
  }
  return garantirVozesPromise;
}

// As 4 vozes padrão embutidas, no formato da API — usadas como fallback
// quando o banco não está configurado ou a lista falha.
function vozesPadraoResposta() {
  return VOZES_PADRAO.map((v, i) => ({ id: i + 1, origem: 'edge', xtts_id: null, ...v }));
}

async function inicializarBanco() {
  if (!pool) {
    console.error('Banco não inicializado porque DATABASE_URL não foi configurada.');
    return;
  }

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS usuarios (
        id SERIAL PRIMARY KEY,
        nome VARCHAR(100) NOT NULL,
        email VARCHAR(150) UNIQUE NOT NULL,
        senha VARCHAR(100) NOT NULL,
        tipo VARCHAR(30) NOT NULL DEFAULT 'comum',
        status VARCHAR(20) NOT NULL DEFAULT 'pendente',
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS anuncios (
        id SERIAL PRIMARY KEY,
        produto VARCHAR(200) NOT NULL,
        texto TEXT NOT NULL,
        usuario_id INTEGER REFERENCES usuarios(id),
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await garantirVozes();

    const checkVozes = await pool.query('SELECT COUNT(*) AS total FROM vozes');
    if (Number(checkVozes.rows[0].total) === 0) {
      for (const voz of VOZES_PADRAO) {
        await pool.query(
          'INSERT INTO vozes (nome, voice_id, genero, descricao, padrao) VALUES ($1, $2, $3, $4, TRUE)',
          [voz.nome, voz.voice_id, voz.genero, voz.descricao]
        );
      }
      console.log('Vozes padrão criadas (Francisca, Antônio, Brenda, Donato).');
    }

    const checkMaster = await pool.query("SELECT 1 FROM usuarios WHERE LOWER(email) = LOWER('master') LIMIT 1");
    if (checkMaster.rows.length === 0) {
      await pool.query(
        "INSERT INTO usuarios (nome, email, senha, tipo, status) VALUES ('Master', 'master', '1234', 'master', 'aprovado')"
      );
      console.log('Usuário master criado com sucesso! (master / 1234)');
    }

    console.log('Banco inicializado com sucesso.');
  } catch (err) {
    console.error('Erro ao inicializar tabelas:', err);
  }
}

inicializarBanco();

function normalizarStatus(status) {
  if (!status) return 'pendente';
  const v = String(status).trim().toLowerCase();
  if (['aprovado', 'rejeitado', 'pendente'].includes(v)) return v;
  return 'pendente';
}

app.get('/api/health', async (req, res) => {
  if (!pool) {
    return bancoIndisponivel(res, 'DATABASE_URL não configurada no ambiente.');
  }

  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, message: 'Banco conectado' });
  } catch (error) {
    console.error('Health check falhou:', error);
    res.status(500).json({ ok: false, message: 'Falha de conexão com o banco' });
  }
});

app.post('/api/login', async (req, res) => {
  if (!pool) {
    return bancoIndisponivel(res, 'Banco de dados não configurado.');
  }

  const { email, usuario, senha } = req.body || {};
  const emailLogin = String(email || usuario || '').trim();

  if (!emailLogin || !senha) {
    return res.status(400).json({ sucesso: false, mensagem: 'E-mail e senha são obrigatórios.' });
  }

  try {
    const resultado = await pool.query(
      'SELECT id, nome, email, senha, tipo, status, created_at FROM usuarios WHERE LOWER(email) = LOWER($1) AND senha = $2',
      [emailLogin, String(senha).trim()]
    );

    if (resultado.rows.length === 0) {
      return res.status(401).json({ sucesso: false, mensagem: 'Usuário ou senha incorretos.' });
    }

    const usuarioLogado = resultado.rows[0];

    if (usuarioLogado.status !== 'aprovado' && usuarioLogado.tipo !== 'master') {
      return res.status(403).json({
        sucesso: false,
        mensagem: 'Sua conta ainda está pendente de aprovação do usuário master.',
      });
    }

    return res.json({ sucesso: true, usuario: usuarioLogado });
  } catch (error) {
    console.error('Erro no login:', error);
    return res.status(500).json({ sucesso: false, mensagem: 'Erro interno no servidor.' });
  }
});

app.get('/api/usuarios', async (req, res) => {
  if (!pool) {
    return bancoIndisponivel(res, 'Banco de dados não configurado.');
  }

  try {
    const lista = await pool.query(
      'SELECT id, nome, email, tipo, status, created_at FROM usuarios ORDER BY id DESC'
    );
    return res.json({ sucesso: true, usuarios: lista.rows });
  } catch (error) {
    console.error('Erro ao listar usuários:', error);
    return res.status(500).json({ sucesso: false, mensagem: 'Erro ao buscar usuários.' });
  }
});

app.post('/api/usuarios', async (req, res) => {
  if (!pool) {
    return bancoIndisponivel(res, 'Banco de dados não configurado.');
  }

  const { nome, email, usuario, senha, tipo } = req.body || {};
  const emailFinal = String(email || usuario || '').trim();

  if (!nome || !emailFinal || !senha) {
    return res.status(400).json({ sucesso: false, mensagem: 'Nome, e-mail e senha são obrigatórios.' });
  }

  try {
    const existe = await pool.query(
      'SELECT 1 FROM usuarios WHERE LOWER(email) = LOWER($1)',
      [emailFinal]
    );

    if (existe.rows.length > 0) {
      return res.status(409).json({ sucesso: false, mensagem: 'Este usuário já existe.' });
    }

    const novo = await pool.query(
      `INSERT INTO usuarios (nome, email, senha, tipo, status)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, nome, email, tipo, status, created_at`,
      [String(nome).trim(), emailFinal, String(senha).trim(), String(tipo || 'comum').trim(), 'pendente']
    );

    return res.status(201).json({ sucesso: true, usuario: novo.rows[0] });
  } catch (error) {
    console.error('Erro ao cadastrar usuário:', error);
    return res.status(500).json({ sucesso: false, mensagem: 'Erro ao cadastrar usuário.' });
  }
});

app.patch('/api/usuarios/:id/status', async (req, res) => {
  if (!pool) {
    return bancoIndisponivel(res, 'Banco de dados não configurado.');
  }

  const { id } = req.params;
  const { status } = req.body || {};
  const statusNormalizado = normalizarStatus(status);

  try {
    const atualizacao = await pool.query(
      'UPDATE usuarios SET status = $1 WHERE id = $2 RETURNING id, nome, email, tipo, status',
      [statusNormalizado, id]
    );

    if (atualizacao.rows.length === 0) {
      return res.status(404).json({ sucesso: false, mensagem: 'Usuário não encontrado.' });
    }

    return res.json({ sucesso: true, usuario: atualizacao.rows[0] });
  } catch (error) {
    console.error('Erro ao atualizar status do usuário:', error);
    return res.status(500).json({ sucesso: false, mensagem: 'Erro ao atualizar status do usuário.' });
  }
});

app.delete('/api/usuarios/:id', async (req, res) => {
  if (!pool) {
    return bancoIndisponivel(res, 'Banco de dados não configurado.');
  }

  const { id } = req.params;

  try {
    const cliente = await pool.connect();
    try {
      await cliente.query('BEGIN');
      await cliente.query('DELETE FROM anuncios WHERE usuario_id = $1', [id]);
      const removido = await cliente.query(
        'DELETE FROM usuarios WHERE id = $1 RETURNING id, nome, email, tipo, status',
        [id]
      );
      await cliente.query('COMMIT');

      if (removido.rows.length === 0) {
        return res.status(404).json({ sucesso: false, mensagem: 'Usuário não encontrado.' });
      }

      return res.json({ sucesso: true, usuario: removido.rows[0] });
    } catch (error) {
      await cliente.query('ROLLBACK');
      throw error;
    } finally {
      cliente.release();
    }
  } catch (error) {
    console.error('Erro ao remover usuário:', error);
    return res.status(500).json({ sucesso: false, mensagem: 'Erro ao remover usuário.' });
  }
});

app.get('/api/anuncios', async (req, res) => {
  if (!pool) {
    return bancoIndisponivel(res, 'Banco de dados não configurado.');
  }

  try {
    const lista = await pool.query(`
      SELECT a.*, u.nome AS usuario_nome
      FROM anuncios a
      LEFT JOIN usuarios u ON u.id = a.usuario_id
      ORDER BY a.id DESC
    `);

    return res.json({ sucesso: true, anuncios: lista.rows });
  } catch (error) {
    console.error('Erro ao listar anúncios:', error);
    return res.status(500).json({ sucesso: false, mensagem: 'Erro ao buscar anúncios.' });
  }
});

app.post('/api/anuncios', async (req, res) => {
  if (!pool) {
    return bancoIndisponivel(res, 'Banco de dados não configurado.');
  }

  const { produto, texto, usuario_id } = req.body || {};

  if (!produto || !texto) {
    return res.status(400).json({ sucesso: false, mensagem: 'Produto e texto são obrigatórios.' });
  }

  try {
    const item = await pool.query(
      `INSERT INTO anuncios (produto, texto, usuario_id)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [String(produto).trim(), String(texto).trim(), usuario_id ? Number(usuario_id) : null]
    );

    return res.status(201).json({ sucesso: true, anuncio: item.rows[0] });
  } catch (error) {
    console.error('Erro ao salvar anúncio:', error);
    return res.status(500).json({ sucesso: false, mensagem: 'Erro ao salvar anúncio.' });
  }
});

app.delete('/api/anuncios/:id', async (req, res) => {
  if (!pool) {
    return bancoIndisponivel(res, 'Banco de dados não configurado.');
  }

  const { id } = req.params;

  try {
    const removido = await pool.query(
      'DELETE FROM anuncios WHERE id = $1 RETURNING *',
      [id]
    );

    if (removido.rows.length === 0) {
      return res.status(404).json({ sucesso: false, mensagem: 'Anúncio não encontrado.' });
    }

    return res.json({ sucesso: true, anuncio: removido.rows[0] });
  } catch (error) {
    console.error('Erro ao remover anúncio:', error);
    return res.status(500).json({ sucesso: false, mensagem: 'Erro ao remover anúncio.' });
  }
});

// ---------- VOZES (Microsoft Edge TTS, neural, gratuitas) ----------

app.get('/api/vozes', async (req, res) => {
  // Sem banco, devolve as 4 vozes padrão embutidas no código,
  // para o app nunca ficar sem voz de locução.
  if (!pool) {
    return res.json({
      sucesso: true,
      xtts_configurado: XTTS_CONFIGURADO,
      vozes: vozesPadraoResposta(),
    });
  }

  // Garante a tabela e as colunas origem/xtts_id antes de consultar
  // (a inicialização do módulo pode não ter terminado nas instâncias
  // serverless do Vercel).
  await garantirVozes();

  try {
    const lista = await pool.query(
      'SELECT id, nome, voice_id, genero, descricao, padrao, origem, xtts_id FROM vozes ORDER BY padrao DESC, nome ASC'
    );
    return res.json({ sucesso: true, xtts_configurado: XTTS_CONFIGURADO, vozes: lista.rows });
  } catch (error) {
    console.error('Erro ao listar vozes:', error);
    // A lista de vozes nunca pode quebrar a tela: devolve as 4 padrão.
    return res.json({
      sucesso: true,
      xtts_configurado: XTTS_CONFIGURADO,
      vozes: vozesPadraoResposta(),
    });
  }
});

app.post('/api/vozes', async (req, res) => {
  if (!pool) {
    return bancoIndisponivel(res, 'Banco de dados não configurado.');
  }

  await garantirVozes();

  const { nome, voice_id, genero, descricao } = req.body || {};
  const nomeFinal = String(nome || '').trim();
  const voiceIdFinal = String(voice_id || '').trim();

  if (!nomeFinal || !voiceIdFinal) {
    return res.status(400).json({ sucesso: false, mensagem: 'Nome e código da voz são obrigatórios.' });
  }

  if (!voiceIdFinal.startsWith('pt-BR-')) {
    return res.status(400).json({ sucesso: false, mensagem: 'O código da voz deve começar com "pt-BR-".' });
  }

  try {
    const existe = await pool.query('SELECT 1 FROM vozes WHERE voice_id = $1', [voiceIdFinal]);
    if (existe.rows.length > 0) {
      return res.status(409).json({ sucesso: false, mensagem: 'Essa voz já está cadastrada.' });
    }

    const nova = await pool.query(
      `INSERT INTO vozes (nome, voice_id, genero, descricao, padrao, origem)
       VALUES ($1, $2, $3, $4, FALSE, 'edge')
       RETURNING id, nome, voice_id, genero, descricao, padrao, origem, xtts_id`,
      [nomeFinal, voiceIdFinal, String(genero || '').trim() || null, String(descricao || '').trim() || null]
    );

    return res.status(201).json({ sucesso: true, voz: nova.rows[0] });
  } catch (error) {
    if (error && error.code === '23505') {
      return res.status(409).json({ sucesso: false, mensagem: 'Essa voz já está cadastrada.' });
    }
    console.error('Erro ao cadastrar voz:', error);
    return res.status(500).json({ sucesso: false, mensagem: 'Erro ao cadastrar voz.' });
  }
});

// ---------- CLONAGEM DE VOZ (XTTS-v2, estilo ElevenLabs, grátis) ----------
// O serviço XTTS roda fora do Vercel (Hugging Face Space gratuito).
// Sem XTTS_URL/XTTS_KEY, só a clonagem fica indisponível (503 claro);
// o resto do app continua funcionando com as vozes neurais.

app.post('/api/vozes/clonar', (req, res) => {
  uploadAudio.single('audio')(req, res, async (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'O áudio é grande demais (máximo 10 MB).'
        : (err.message || 'Arquivo de áudio inválido.');
      return res.status(400).json({ sucesso: false, mensagem: msg });
    }

    if (!XTTS_CONFIGURADO) {
      return xttsNaoConfigurado(res);
    }

    if (!pool) {
      return bancoIndisponivel(res, 'Banco de dados não configurado.');
    }

    // Garante a tabela e as colunas origem/xtts_id antes de consultar/salvar.
    await garantirVozes();

    const nome = String((req.body && req.body.nome) || '').trim();
    const descricao = String((req.body && req.body.descricao) || '').trim();

    if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
      return res.status(400).json({ sucesso: false, mensagem: 'Envie um arquivo de áudio (WAV ou MP3, 6 a 30 segundos).' });
    }

    if (!nome) {
      return res.status(400).json({ sucesso: false, mensagem: 'Informe o nome da voz clonada.' });
    }

    // Slug único para o voice_id (e para o name enviado ao XTTS).
    let slug = gerarSlug(nome);
    let baseSlug = slug;
    let n = 2;
    try {
      while (true) {
        const existe = await pool.query('SELECT 1 FROM vozes WHERE voice_id = $1', [slug]);
        if (existe.rows.length === 0) break;
        slug = `${baseSlug}-${n}`;
        n += 1;
      }
    } catch (error) {
      console.error('Erro ao verificar slug da voz:', error);
      return res.status(500).json({ sucesso: false, mensagem: 'Erro interno no servidor.' });
    }

    try {
      const form = new FormData();
      form.append('audio', new Blob([req.file.buffer], { type: req.file.mimetype || 'audio/wav' }), req.file.originalname || 'voz.wav');
      form.append('name', slug);
      form.append('description', descricao);

      const { ok, status, resp } = await chamarXTTS('/clone', {
        method: 'POST',
        headers: { key: XTTS_KEY },
        body: form,
      });

      if (!ok) {
        let detalhe = '';
        try {
          const texto = await resp.text();
          detalhe = texto ? ` (${texto.slice(0, 200)})` : '';
        } catch (e) { /* sem corpo */ }
        return res.status(502).json({ sucesso: false, mensagem: `Serviço de clonagem respondeu com erro (HTTP ${status}).${detalhe}` });
      }
    } catch (error) {
      if (error && error.timeout) {
        return res.status(502).json({ sucesso: false, mensagem: error.message });
      }
      console.error('Erro ao clonar voz:', error && error.message ? error.message : error);
      return res.status(502).json({ sucesso: false, mensagem: 'Serviço de clonagem indisponível no momento. Tente novamente.' });
    }

    // Voz clonada no serviço: agora salva na lista do app (tabela vozes),
    // para ficar junto com as outras vozes e persistir entre redeploys.
    try {
      const nova = await pool.query(
        `INSERT INTO vozes (nome, voice_id, genero, descricao, padrao, origem, xtts_id)
         VALUES ($1, $2, $3, $4, FALSE, 'clone', $5)
         RETURNING id, nome, voice_id, genero, descricao, padrao, origem, xtts_id`,
        [nome, slug, null, descricao || null, slug]
      );

      return res.status(201).json({ sucesso: true, voz: nova.rows[0] });
    } catch (error) {
      if (error && error.code === '23505') {
        return res.status(409).json({ sucesso: false, mensagem: 'Já existe uma voz com esse nome.' });
      }
      console.error('Voz clonada no XTTS, mas erro ao salvar na lista de vozes:', error);
      return res.status(500).json({ sucesso: false, mensagem: 'A voz foi clonada no serviço, mas não pôde ser salva na lista de vozes. Tente novamente.' });
    }
  });
});

app.delete('/api/vozes/:id', async (req, res) => {
  if (!pool) {
    return bancoIndisponivel(res, 'Banco de dados não configurado.');
  }

  await garantirVozes();

  const { id } = req.params;

  try {
    const atual = await pool.query('SELECT id, padrao FROM vozes WHERE id = $1', [id]);
    if (atual.rows.length === 0) {
      return res.status(404).json({ sucesso: false, mensagem: 'Voz não encontrada.' });
    }

    if (atual.rows[0].padrao) {
      return res.status(400).json({ sucesso: false, mensagem: 'Voz padrão não pode ser excluída.' });
    }

    const removida = await pool.query(
      'DELETE FROM vozes WHERE id = $1 RETURNING id, nome, voice_id, genero, descricao, padrao, origem, xtts_id',
      [id]
    );

    return res.json({ sucesso: true, voz: removida.rows[0] });
  } catch (error) {
    console.error('Erro ao remover voz:', error);
    return res.status(500).json({ sucesso: false, mensagem: 'Erro ao remover voz.' });
  }
});

app.post('/api/falar', async (req, res) => {
  const { texto, voz } = req.body || {};
  const textoFinal = String(texto || '').trim();

  if (!textoFinal) {
    return res.status(400).json({ sucesso: false, mensagem: 'Texto é obrigatório.' });
  }

  if (textoFinal.length > 1000) {
    return res.status(400).json({ sucesso: false, mensagem: 'Texto deve ter no máximo 1000 caracteres.' });
  }

  // Resolve a voz: aceita o voice_id (ex.: pt-BR-FranciscaNeural),
  // o id numérico da tabela, ou os nomes antigos (feminina/masculina).
  // Voz clonada (origem='clone') usa o serviço XTTS; voz neural usa Edge TTS.
  let voiceId = mapearVozAntiga(voz) || String(voz || '').trim() || VOZES_PADRAO[0].voice_id;
  let origemVoz = 'edge';
  let xttsId = null;

  if (pool) {
    try {
      // Garante a tabela e as colunas origem/xtts_id antes de consultar.
      await garantirVozes();

      const ehIdNumerico = /^\d+$/.test(String(voz || ''));
      const resultado = await pool.query(
        ehIdNumerico
          ? 'SELECT voice_id, origem, xtts_id FROM vozes WHERE id = $1'
          : 'SELECT voice_id, origem, xtts_id FROM vozes WHERE voice_id = $1',
        [ehIdNumerico ? Number(voz) : voiceId]
      );

      if (resultado.rows.length > 0) {
        voiceId = resultado.rows[0].voice_id;
        origemVoz = resultado.rows[0].origem || 'edge';
        xttsId = resultado.rows[0].xtts_id || null;
      } else if (!VOZES_PADRAO.some(v => v.voice_id === voiceId)) {
        return res.status(400).json({ sucesso: false, mensagem: 'Voz inválida.' });
      }
    } catch (error) {
      console.error('Erro ao resolver voz:', error);
      return res.status(500).json({ sucesso: false, mensagem: 'Erro interno no servidor.' });
    }
  } else if (!VOZES_PADRAO.some(v => v.voice_id === voiceId)) {
    return res.status(400).json({ sucesso: false, mensagem: 'Voz inválida.' });
  }

  // Voz clonada: gera o áudio no serviço XTTS.
  if (origemVoz === 'clone') {
    if (!XTTS_CONFIGURADO) {
      return xttsNaoConfigurado(res);
    }
    if (!xttsId) {
      return res.status(400).json({ sucesso: false, mensagem: 'Voz clonada sem referência no serviço XTTS.' });
    }
    try {
      const { ok, status, resp } = await chamarXTTS('/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', key: XTTS_KEY },
        body: JSON.stringify({ text: textoFinal, voice: xttsId, language: 'pt', format: 'mp3', speed: 1.0 }),
      });
      if (!ok) {
        return res.status(502).json({ sucesso: false, mensagem: `Serviço de clonagem respondeu com erro (HTTP ${status}).` });
      }
      const audio = Buffer.from(await resp.arrayBuffer());
      if (!audio || audio.length === 0) {
        return res.status(502).json({ sucesso: false, mensagem: 'Serviço de clonagem devolveu áudio vazio.' });
      }
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Content-Length', audio.length);
      return res.send(audio);
    } catch (error) {
      if (error && error.timeout) {
        return res.status(502).json({ sucesso: false, mensagem: error.message });
      }
      console.error('Erro no serviço de clonagem (XTTS):', error && error.message ? error.message : error);
      return res.status(502).json({ sucesso: false, mensagem: 'Serviço de clonagem indisponível no momento. Tente novamente.' });
    }
  }

  // Voz neural (Edge TTS).
  try {
    const tts = new EdgeTTS();
    const resultado = await tts.generate(textoFinal, voiceId, {
      rate: '+0%',
      pitch: '+0Hz',
      timeout: 30000,
    });

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', resultado.audio.length);
    return res.send(resultado.audio);
  } catch (error) {
    console.error('Erro no serviço de voz (Edge TTS):', error && error.message ? error.message : error);
    return res.status(502).json({ sucesso: false, mensagem: 'Serviço de voz indisponível no momento. Tente novamente.' });
  }
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Servidor rodando na porta ${PORT}`);
});
