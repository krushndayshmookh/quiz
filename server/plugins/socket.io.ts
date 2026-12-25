import { Server as SocketIOServer } from 'socket.io'
import { randomUUID } from 'node:crypto'
import {
  state,
  validateAnswer,
  countCorrectMatchPairs,
  calculateBlitzScore,
  getLeaderboard,
  getFullLeaderboard,
  getSafeQuestion,
  getSafeQuestionForPlayer,
  type Player,
  unshuffleAnswer,
  clearTimer,
  resetState,
} from '../utils/state'

let initialized = false

function setupSocketIO(httpServer: any, adminPassword: string) {
  if (initialized) return
  initialized = true

  const io = new SocketIOServer(httpServer, {
    cors: { origin: '*', methods: ['GET', 'POST'] },
    serveClient: false,
    path: '/socket.io/',
    transports: ['websocket', 'polling'],
  })

  state.io = io

  console.log('[socket] Socket.IO server initialized')

  // ─── Helpers ────────────────────────────────────────────────────────────────

  const REVEAL_DELAY_MS = 2500

  /**
   * Emit the correct-answer reveal to players, then — after a short delay so
   * players can read the answer — transition to the leaderboard phase.
   */
  function revealAndTransition(questionIndex: number) {
    processAnswersAndScore()
    emitRevealForQuestion(questionIndex)
    // Broadcast a locked signal so clients disable inputs immediately
    io.emit('quiz:locked', { questionIndex })
    emitAdminState()
    setTimeout(() => {
      emitLeaderboard()
      state.phase = 'leaderboard'
      emitAdminState()
    }, REVEAL_DELAY_MS)
  }

  function emitAdminState() {
    io.to('admin').emit('admin:state', {
      phase: state.phase,
      quiz: state.quiz ? {
        title: state.quiz.title,
        mode: state.quiz.mode,
        timePerQuestion: state.quiz.timePerQuestion,
        questions: state.quiz.questions, // WITH answers for admin
        questionCount: state.quiz.questions.length,
      } : null,
      currentQuestionIndex: state.currentQuestionIndex,
      timerRemaining: state.timerRemaining,
      questionLocked: state.questionLocked,
      hideScores: state.hideScores,
      allowLateJoin: state.allowLateJoin,
      players: [...state.players.values()].map(p => ({
        id: p.id,
        name: p.name,
        score: p.score,
        connected: p.connected,
        eliminated: p.eliminated,
        spectator: p.spectator,
        submitted: p.submitTime !== undefined,
        answers: Object.fromEntries(
          Object.entries(p.answers).map(([qi, ans]) => [
            qi,
            { answer: ans, correct: validateAnswer(Number(qi), ans) },
          ])
        ),
      })),
      leaderboard: getLeaderboard(),
      playerCount: state.players.size,
    })
  }

  function broadcastPlayers() {
    console.log('[socket] broadcasting players:updated', state.players.size, 'players')
    io.emit('players:updated', {
      players: [...state.players.values()].map(p => ({
        id: p.id,
        name: p.name,
        connected: p.connected,
        eliminated: p.eliminated,
        score: p.score,
      })),
    })
    emitAdminState()
  }

  function startTimer(durationSeconds: number, onExpire: () => void) {
    console.log('[socket] startTimer', durationSeconds, 'seconds')
    clearTimer()
    state.timerRemaining = durationSeconds
    state.questionStartTime = Date.now()

    state.timerInterval = setInterval(() => {
      state.timerRemaining--
      io.emit('quiz:timer', { remaining: state.timerRemaining })
      emitAdminState()

      if (state.timerRemaining <= 0) {
        clearTimer()
        onExpire()
      }
    }, 1000)
  }

  function processAnswersAndScore() {
    console.log('[socket] processAnswersAndScore, qIndex:', state.currentQuestionIndex)
    const mode = state.quiz?.mode
    const qIndex = state.currentQuestionIndex

    for (const player of state.players.values()) {
      if (player.eliminated) continue

      const playerAnswer = player.answers[qIndex]
      const hasAnswer = playerAnswer !== undefined

      if (mode === 'survival') {
        if (!hasAnswer || !validateAnswer(qIndex, playerAnswer)) {
          player.eliminated = true
          io.to(player.id).emit('quiz:eliminated', { reason: hasAnswer ? 'wrong' : 'timeout' })
        } else {
          // Survived: 1000 base points + speed tiebreaker (0–200)
          // Primary rank = questions survived; speed only breaks ties within the same count
          const answerMs = (player.answerTime[qIndex] ?? 0) - state.questionStartTime
          const timeLimit = state.quiz?.timePerQuestion ?? 30
          const ratio = Math.max(0, 1 - answerMs / (timeLimit * 1000))
          player.score += 1000 + Math.floor(200 * ratio)
        }
      } else if (mode === 'blitz') {
        if (hasAnswer) {
          const q = state.quiz!.questions[qIndex]
          const answerMs = (player.answerTime[qIndex] ?? 0) - state.questionStartTime
          const timeLimit = state.quiz?.timePerQuestion ?? 30
          if (q?.type === 'match') {
            // Partial scoring: award proportional points for each correct pair
            const totalPairs = (q.answer as number[][]).length || 1
            const correctPairs = countCorrectMatchPairs(qIndex, playerAnswer)
            if (correctPairs > 0) {
              player.score += Math.round(calculateBlitzScore(answerMs, timeLimit) * correctPairs / totalPairs)
            }
          } else if (validateAnswer(qIndex, playerAnswer)) {
            player.score += calculateBlitzScore(answerMs, timeLimit)
          }
        }
      }
    }

    state.questionLocked = true

    // If survival mode and all non-spectator players are eliminated, end quiz
    if (mode === 'survival') {
      const activePlayers = [...state.players.values()].filter(p => !p.spectator)
      const allEliminated = activePlayers.length > 0 && activePlayers.every(p => p.eliminated)
      if (allEliminated) {
        // End the quiz — everyone was eliminated on this question
        setTimeout(() => {
          state.phase = 'ended'
          const lb = getFullLeaderboard()
          io.emit('quiz:ended', { leaderboard: lb, title: state.quiz?.title, mode: state.quiz?.mode })
          emitAdminState()
        }, 3500) // after reveal delay so players can see the answer
      }
    }
  }

  function emitLeaderboard() {
    console.log('[socket] emitLeaderboard')
    const lb = state.quiz?.mode === 'survival' ? getFullLeaderboard() : getLeaderboard()
    io.emit('quiz:leaderboard', { leaderboard: lb, questionIndex: state.currentQuestionIndex })
    emitAdminState()
  }

  function emitRevealForQuestion(questionIndex: number) {
    const q = state.quiz?.questions[questionIndex]
    if (!q) return

    if (q.type === 'mcq') {
      const originalAnswer = q.answer as number
      for (const [id, player] of state.players) {
        const map = player.shuffleMap[questionIndex]
        const shuffledAnswer = map
          ? map.findIndex((orig: number) => orig === originalAnswer)
          : originalAnswer
        io.to(id).emit('quiz:reveal', {
          questionIndex,
          correctAnswer: shuffledAnswer >= 0 ? shuffledAnswer : originalAnswer,
        })
      }
    } else {
      io.emit('quiz:reveal', { questionIndex, correctAnswer: q.answer })
    }
  }

  async function emitQuestionToAll(questionIndex: number, extra: Record<string, unknown> = {}) {
    const q = state.quiz!.questions[questionIndex]
    const safeQ = getSafeQuestion(q)
    const base = {
      index: questionIndex,
      total: state.quiz!.questions.length,
      timer: state.quiz!.timePerQuestion ?? 30,
      locked: false,
      ...extra,
    }

    let sentCount = 0
    for (const [id, player] of state.players) {
      if (player.spectator || !player.connected) continue
      const playerSafeQ = getSafeQuestionForPlayer(q, questionIndex, player)
      io.to(id).emit('quiz:question', { question: playerSafeQ, ...base })
      sentCount++
      console.log('[socket] sent question to player:', player.name, id)
    }
    console.log('[socket] emitQuestionToAll: sent to', sentCount, 'players, state.players:', state.players.size)

    io.to('spectators').emit('quiz:question', { question: safeQ, ...base })
    console.log('[socket] sent question to spectators room')
  }

  // ─── Connection ──────────────────────────────────────────────────────────────

  io.on('connection', (socket) => {
    // Guard every handler: a missing payload or a thrown error must not take the process down.
    const rawOn = socket.on.bind(socket)
    socket.on = ((event: string, handler: (...args: any[]) => any) =>
      rawOn(event, (...args: any[]) => {
        if (args[0] === undefined || args[0] === null) args[0] = {}
        try {
          const result = handler(...args)
          if (result && typeof result.catch === 'function') {
            result.catch((err: unknown) => console.error(`[socket] ${event} failed`, err))
          }
        } catch (err) {
          console.error(`[socket] ${event} failed`, err)
        }
      })) as typeof socket.on

    console.log('[socket] New connection:', socket.id)

    // ─── Admin handlers ───────────────────────────────────────────────────────

    socket.on('admin:login', ({ password }: { password: string }) => {
      console.log('[socket] admin:login attempt')
      if (password !== adminPassword) {
        socket.emit('admin:error', { message: 'Invalid password' })
        return
      }
      socket.join('admin')
      const token = randomUUID()
      state.adminToken = token
      socket.emit('admin:authenticated', { token })
      emitAdminState()
    })

    socket.on('admin:loginWithToken', ({ token }: { token: string }) => {
      console.log('[socket] admin:loginWithToken attempt')
      if (!token || token !== state.adminToken) {
        socket.emit('admin:error', { message: 'Session expired — please log in again' })
        return
      }
      socket.join('admin')
      socket.emit('admin:authenticated', { token })
      emitAdminState()
    })

    socket.on('admin:upload', (quiz: any) => {
      if (!socket.rooms.has('admin')) {
        socket.emit('admin:error', { message: 'Not authenticated' })
        return
      }
      if (!quiz?.title || typeof quiz.title !== 'string') {
        socket.emit('admin:error', { message: 'Invalid quiz: missing title' })
        return
      }
      if (!quiz.mode || !['classic', 'blitz', 'survival'].includes(quiz.mode)) {
        socket.emit('admin:error', { message: 'Invalid quiz: mode must be classic, blitz, or survival' })
        return
      }
      if (!Array.isArray(quiz.questions) || quiz.questions.length === 0) {
        socket.emit('admin:error', { message: 'Invalid quiz: must have at least one question' })
        return
      }
      for (const q of quiz.questions) {
        if (!q.type || !q.question) {
          socket.emit('admin:error', { message: 'Invalid quiz: each question must have type and question fields' })
          return
        }
        // MCQ answer must be an integer index within options range
        if (q.type === 'mcq') {
          if (!Array.isArray(q.options) || q.options.length === 0) {
            socket.emit('admin:error', { message: `Invalid quiz: MCQ question "${q.question.slice(0, 40)}" must have options array` })
            return
          }
          if (typeof q.answer !== 'number' || !Number.isInteger(q.answer) || q.answer < 0 || q.answer >= q.options.length) {
            socket.emit('admin:error', { message: `Invalid quiz: MCQ answer for "${q.question.slice(0, 40)}" must be an integer index (0–${(q.options?.length ?? 1) - 1}), not "${q.answer}"` })
            return
          }
        }
      }

      state.quiz = quiz
      state.phase = 'lobby'
      state.currentQuestionIndex = -1
      state.questionLocked = false
      // Reset player scores/answers but keep them connected
      for (const player of state.players.values()) {
        player.score = 0
        player.answers = {}
        player.answerTime = {}
        player.eliminated = false
        player.spectator = false
        player.shuffleMap = {}
        player.submitTime = undefined
      }

      socket.emit('admin:quizLoaded', {
        title: quiz.title,
        mode: quiz.mode,
        questionCount: quiz.questions.length,
      })
      io.emit('quiz:loaded', {
        title: quiz.title,
        mode: quiz.mode,
        questionCount: quiz.questions.length,
      })
      emitAdminState()
    })

    socket.on('admin:start', async () => {
      if (!socket.rooms.has('admin')) return
      if (!state.quiz) { socket.emit('admin:error', { message: 'No quiz loaded' }); return }
      if (state.phase !== 'lobby') { socket.emit('admin:error', { message: 'Not in lobby' }); return }

      state.phase = 'question'

      if (state.quiz.mode === 'classic') {
        io.emit('quiz:started', { mode: 'classic', title: state.quiz.title })
        let sentCount = 0
        for (const [id, player] of state.players) {
          if (player.spectator || !player.connected) continue
          const safeQuestions = state.quiz.questions.map((q: any, i: number) => getSafeQuestionForPlayer(q, i, player))
          io.to(id).emit('quiz:allQuestions', {
            questions: safeQuestions,
            title: state.quiz.title,
            total: safeQuestions.length,
            hideScores: state.hideScores,
          })
          sentCount++
          console.log('[socket] sent allQuestions to:', player.name, id)
        }
        console.log('[socket] classic start: sent to', sentCount, 'players')
        state.currentQuestionIndex = 0
      } else {
        io.emit('quiz:started', { mode: state.quiz.mode, title: state.quiz.title })
        state.currentQuestionIndex = 0
        state.questionLocked = false
        await emitQuestionToAll(0)
        startTimer(state.quiz.timePerQuestion ?? 30, () => {
          revealAndTransition(state.currentQuestionIndex)
        })
      }
      emitAdminState()
    })

    socket.on('admin:next', async () => {
      if (!socket.rooms.has('admin')) return
      if (!state.quiz) { socket.emit('admin:error', { message: 'No quiz loaded' }); return }
      if (state.quiz.mode === 'classic') { socket.emit('admin:error', { message: 'Classic mode has no next' }); return }

      const nextIndex = state.currentQuestionIndex + 1

      if (state.phase === 'question') {
        clearTimer()
        revealAndTransition(state.currentQuestionIndex)
        return
      }

      if (state.phase === 'leaderboard') {
        if (nextIndex >= state.quiz.questions.length) {
          state.phase = 'ended'
          const lb = state.quiz.mode === 'survival' ? getFullLeaderboard() : getLeaderboard()
          io.emit('quiz:ended', { leaderboard: lb, title: state.quiz.title, mode: state.quiz.mode })
          emitAdminState()
          return
        }

        state.currentQuestionIndex = nextIndex
        state.questionLocked = false
        state.phase = 'question'
        await emitQuestionToAll(nextIndex)
        startTimer(state.quiz.timePerQuestion ?? 30, () => {
          revealAndTransition(state.currentQuestionIndex)
        })
        emitAdminState()
        return
      }

      socket.emit('admin:error', { message: `Cannot advance in phase: ${state.phase}` })
    })

    socket.on('admin:lock', () => {
      if (!socket.rooms.has('admin')) return
      if (state.phase !== 'question') { socket.emit('admin:error', { message: 'Not in question phase' }); return }
      if (state.quiz?.mode === 'classic') { socket.emit('admin:error', { message: 'Classic mode cannot lock' }); return }
      clearTimer()
      revealAndTransition(state.currentQuestionIndex)
    })

    socket.on('admin:end', () => {
      if (!socket.rooms.has('admin')) return
      clearTimer()
      state.phase = 'ended'

      if (state.quiz?.mode === 'classic') {
        const lb = getLeaderboard()
        const basePayload = { leaderboard: lb, title: state.quiz.title, mode: state.quiz.mode }

        // Send per-player with shuffled correct answers embedded for review page
        for (const [id, player] of state.players.entries()) {
          if (player.spectator) {
            io.to(id).emit('quiz:ended', basePayload)
            continue
          }
          const correctAnswers: Record<number, unknown> = {}
          for (let qi = 0; qi < state.quiz.questions.length; qi++) {
            const q = state.quiz.questions[qi]
            if (q.type === 'mcq') {
              const originalAnswer = q.answer as number
              const map = player.shuffleMap[qi]
              const shuffledAnswer = map
                ? map.findIndex((orig: number) => orig === originalAnswer)
                : originalAnswer
              correctAnswers[qi] = shuffledAnswer >= 0 ? shuffledAnswer : originalAnswer
            } else {
              correctAnswers[qi] = q.answer
            }
          }
          io.to(id).emit('quiz:ended', { ...basePayload, correctAnswers, score: player.score })
        }
      } else {
        const lb = state.quiz?.mode === 'survival' ? getFullLeaderboard() : getLeaderboard()
        io.emit('quiz:ended', {
          leaderboard: lb,
          title: state.quiz?.title,
          mode: state.quiz?.mode,
        })
      }
      emitAdminState()
    })

    socket.on('admin:reset', () => {
      if (!socket.rooms.has('admin')) return
      resetState()
      io.emit('quiz:reset', {})
      broadcastPlayers()
      emitAdminState()
    })

    // Toggle score visibility for classic mode
    socket.on('admin:hideScores', ({ hide }: { hide: boolean }) => {
      if (!socket.rooms.has('admin')) return
      state.hideScores = hide
      io.emit('quiz:hideScores', { hide })
      emitAdminState()
    })

    // Toggle late-join: when on, players joining mid-quiz participate instead of spectating
    socket.on('admin:allowLateJoin', ({ allow }: { allow: boolean }) => {
      if (!socket.rooms.has('admin')) return
      state.allowLateJoin = allow
      emitAdminState()
    })

    // ─── Player joins quiz ────────────────────────────────────────────────────

    socket.on('player:join', ({ name, key }: { name: string; key?: string }) => {
      if (!name || typeof name !== 'string') return
      const trimmed = name.trim().slice(0, 32)
      if (!trimmed) return
      // The device key tells a returning player from a second person with the same name.
      const playerKey = typeof key === 'string' && key.length >= 8 && key.length <= 64 ? key : undefined
      const nameTaken = (candidate: string, except?: Player) =>
        [...state.players.values()].some(p => p !== except && p.name === candidate)
      const uniqueName = (base: string, except?: Player) => {
        if (!nameTaken(base, except)) return base
        for (let i = 2; ; i++) {
          const suffix = ` ${i}`
          const candidate = base.slice(0, 32 - suffix.length) + suffix
          if (!nameTaken(candidate, except)) return candidate
        }
      }
      console.log('[socket] player:join', { socketId: socket.id, name: trimmed, phase: state.phase })
      // Deduplicate - if this socket already joined with same name, skip
      const alreadyJoined = state.players.get(socket.id)
      if (alreadyJoined && alreadyJoined.name === trimmed) {
        console.log('[socket] duplicate join, skipping:', trimmed)
        socket.emit('quiz:joined', {
          name: alreadyJoined.name,
          phase: state.phase,
          quizTitle: state.quiz?.title ?? null,
          mode: state.quiz?.mode ?? null,
          eliminated: alreadyJoined.eliminated,
          spectator: alreadyJoined.spectator ?? false,
        })
        return
      }

      // Same socket, new name: rename the player instead of starting them over
      if (alreadyJoined) {
        alreadyJoined.name = uniqueName(trimmed, alreadyJoined)
        if (playerKey) alreadyJoined.key = playerKey
      }

      // Reconnect: the same device (key) comes back on a new socket. Clients without a
      // key (pages opened before this change) are still matched by name.
      const existing = alreadyJoined
        ? undefined
        : playerKey
          ? [...state.players.values()].find(p => p.key === playerKey)
          : [...state.players.values()].find(p => p.name === trimmed && !p.key)
      if (alreadyJoined) {
        // nothing more to do
      } else if (existing) {
        const oldId = existing.id
        state.players.delete(oldId)
        existing.id = socket.id
        existing.connected = true
        if (existing.name !== trimmed) existing.name = uniqueName(trimmed, existing)
        state.players.set(socket.id, existing)
        console.log('[socket] reconnect:', existing.name, 'old:', oldId, 'new:', socket.id)
      } else {
        const isLateJoin = !state.allowLateJoin && state.phase !== 'lobby' && state.phase !== 'idle'
        // A second person with a name already in use gets "Name 2", "Name 3", ...
        const finalName = uniqueName(trimmed)
        state.players.set(socket.id, {
          id: socket.id,
          name: finalName,
          key: playerKey,
          score: 0,
          answers: {},
          answerTime: {},
          eliminated: false,
          connected: true,
          shuffleMap: {},
          spectator: isLateJoin,
        })
        if (isLateJoin) {
          console.log('[socket] late join — spectator:', finalName)
          socket.join('spectators')
        }
      }

      const player = state.players.get(socket.id)!
      socket.join('players')
      if (!player.spectator) {
        socket.join('active-players')
      }
      console.log('[socket] player rooms:', [...socket.rooms], 'spectator:', player.spectator ?? false)
      socket.emit('quiz:joined', {
        name: player.name,
        phase: state.phase,
        quizTitle: state.quiz?.title ?? null,
        mode: state.quiz?.mode ?? null,
        eliminated: player.eliminated,
        spectator: player.spectator ?? false,
        submitted: player.submitTime !== undefined,
        score: player.score,
      })

      // If quiz already active in classic mode, send all questions
      if (state.phase === 'question' && state.quiz?.mode === 'classic') {
        const p = state.players.get(socket.id)
        const safeQuestions = p
          ? state.quiz.questions.map((q, i) => getSafeQuestionForPlayer(q, i, p))
          : state.quiz.questions.map(getSafeQuestion)
        socket.emit('quiz:allQuestions', {
          questions: safeQuestions,
          title: state.quiz.title,
          total: safeQuestions.length,
          hideScores: state.hideScores,
        })
      }

      // If mid-question in blitz/survival, send current question + timer
      if (state.phase === 'question' && state.quiz?.mode !== 'classic') {
        const q = state.quiz?.questions[state.currentQuestionIndex]
        const p = state.players.get(socket.id)
        if (q && p) {
          socket.emit('quiz:question', {
            question: getSafeQuestionForPlayer(q, state.currentQuestionIndex, p),
            index: state.currentQuestionIndex,
            total: state.quiz!.questions.length,
            timer: state.timerRemaining,
            locked: state.questionLocked,
            // lets a rejoining player see that their answer is already in
            answered: p.answers[state.currentQuestionIndex] !== undefined,
          })
        }
      }

      // Rejoining (reload, phone woke up) between questions or after the end: resend the standings
      if (state.phase === 'leaderboard' && state.quiz?.mode !== 'classic') {
        const lb = state.quiz?.mode === 'survival' ? getFullLeaderboard() : getLeaderboard()
        socket.emit('quiz:leaderboard', { leaderboard: lb, questionIndex: state.currentQuestionIndex })
      }
      if (state.phase === 'ended' && state.quiz) {
        socket.emit('quiz:ended', { leaderboard: getFullLeaderboard(), title: state.quiz.title, mode: state.quiz.mode, score: player.score })
      }

      broadcastPlayers()
    })

    // Player answer (blitz / survival — per question)
    socket.on('player:answer', ({ questionIndex, answer }: { questionIndex: number; answer: unknown }) => {
      console.log('[socket] player:answer', { socketId: socket.id, questionIndex, answer })
      const player = state.players.get(socket.id)
      if (!player || player.eliminated) return
      if (player.spectator) return
      if (state.phase !== 'question') return
      if (state.questionLocked) return
      if (state.quiz?.mode === 'classic') return
      if (questionIndex !== state.currentQuestionIndex) return
      if (player.answers[questionIndex] !== undefined) return // no re-answering

      player.answers[questionIndex] = unshuffleAnswer(questionIndex, answer, player)
      player.answerTime[questionIndex] = Date.now()

      socket.emit('quiz:answerAck', { questionIndex })

      // Broadcast updated answer count to admin
      io.emit('quiz:answerCount', {
        questionIndex,
        count: [...state.players.values()].filter(p => p.answers[questionIndex] !== undefined && !p.eliminated).length,
        total: [...state.players.values()].filter(p => !p.eliminated).length,
      })
      emitAdminState()

      // Auto-lock when all active players have answered
      const activePlayers = [...state.players.values()].filter(
        p => !p.eliminated && !p.spectator && p.connected,
      )
      const allAnswered = activePlayers.length > 0
        && activePlayers.every(p => p.answers[questionIndex] !== undefined)
      if (allAnswered && state.phase === 'question' && !state.questionLocked) {
        clearTimer()
        revealAndTransition(questionIndex)
      }
    })

    // Player submit (classic — all questions at once)
    socket.on('player:submit', ({ answers }: { answers: Record<number, unknown> }) => {
      console.log('[socket] player:submit', { socketId: socket.id, answerCount: Object.keys(answers).length })
      const player = state.players.get(socket.id)
      if (!player) return
      if (player.spectator) return
      if (state.phase !== 'question') return
      if (state.quiz?.mode !== 'classic') return
      if (player.submitTime) return // already submitted

      // Unshuffle MCQ answers back to original indices
      const unshuffled: Record<number, unknown> = {}
      for (const [idx, ans] of Object.entries(answers)) {
        unshuffled[Number(idx)] = unshuffleAnswer(Number(idx), ans, player)
      }
      player.answers = unshuffled
      player.submitTime = Date.now()

      // Score classic mode immediately
      let score = 0
      for (let i = 0; i < (state.quiz?.questions.length ?? 0); i++) {
        if (validateAnswer(i, unshuffled[i])) score += 100
      }
      player.score = score

      socket.emit('quiz:submitAck', { score })

      io.emit('quiz:submitCount', {
        count: [...state.players.values()].filter(p => p.submitTime !== undefined).length,
        total: state.players.size,
      })
      emitAdminState()
    })

    // Spectators (leaderboard page)
    socket.on('spectator:join', () => {
      console.log('[socket] spectator:join', socket.id)
      socket.join('spectators')
      // Send current state
      socket.emit('quiz:joined', {
        phase: state.phase,
        quizTitle: state.quiz?.title ?? null,
        mode: state.quiz?.mode ?? null,
      })
      broadcastPlayers()
    })

    // Disconnection
    socket.on('disconnect', () => {
      console.log('[socket] disconnect', socket.id)
      const player = state.players.get(socket.id)
      if (player) {
        if (state.phase === 'lobby' || state.phase === 'idle') {
          // In lobby: remove entirely
          state.players.delete(socket.id)
          console.log('[socket] removed player from lobby:', player.name)
        } else {
          // During quiz: mark offline, keep for scores
          player.connected = false
        }
        broadcastPlayers()
      }
    })
  })

  // Expose for API routes
  ;(global as any).__nstQuizIo = {
    io,
    startTimer,
    processAnswersAndScore,
    emitLeaderboard,
    emitRevealForQuestion,
    emitAdminState,
    revealAndTransition,
    broadcastPlayers,
  }

  console.log('[nst-quiz] Socket.IO server attached')
}

export default defineNitroPlugin((nitroApp: any) => {
  const config = useRuntimeConfig()
  // ADMIN_PASSWORD from the runtime environment wins over the value baked in at build time.
  const adminPassword = process.env.ADMIN_PASSWORD || (config.adminPassword as string) || 'admin'

  // 'listen:node' provides the raw Node HTTP server (Nitro 2.x / Nuxt 3.10+, works in dev + prod)
  nitroApp.hooks.hook('listen:node', (server: any) => {
    setupSocketIO(server, adminPassword)
  })

  // Fallback for older Nitro: 'listen' hook (production)
  nitroApp.hooks.hook('listen', (server: any) => {
    setupSocketIO(server, adminPassword)
  })

  // Last-resort fallback: grab server from first request, but defer via setImmediate
  // so Socket.IO doesn't intercept the request that triggered this hook
  nitroApp.hooks.hook('request', (event: any) => {
    if (!initialized && event.node?.req?.socket?.server) {
      const server = event.node.req.socket.server
      setImmediate(() => setupSocketIO(server, adminPassword))
    }
  })
})
