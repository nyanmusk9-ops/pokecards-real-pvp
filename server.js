const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const CARDS_MINT = "DDwTGCjAVsEFfvAMV3ZX5353LW4E2gMMANb5Lj9Ppump";
const SOLANA_RPCS = ["https://solana-rpc.publicnode.com","https://api.mainnet-beta.solana.com"];
const MIN_BALANCE = Number(process.env.MIN_BALANCE || 1);
const PORT = process.env.PORT || 3000;

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
app.use(express.static("public"));

let queue = [];
const rooms = new Map();

async function rpcCall(body){
  for(const url of SOLANA_RPCS){
    try{
      const res = await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
      if(!res.ok) continue;
      const json = await res.json();
      if(json.error) continue;
      return json;
    }catch(e){ console.warn("RPC failed", url, e.message); }
  }
  throw new Error("All RPC endpoints failed");
}

async function getCardsBalance(wallet){
  const json = await rpcCall({
    jsonrpc:"2.0", id:1, method:"getTokenAccountsByOwner",
    params:[wallet,{mint:CARDS_MINT},{encoding:"jsonParsed",commitment:"confirmed"}]
  });
  const accounts = json.result?.value || [];
  let total = 0;
  for(const acc of accounts){
    total += acc.account.data.parsed.info.tokenAmount.uiAmount || 0;
  }
  return total;
}

function makeFighter(card){
  const p = Number(card.power || card.basePower || 30);
  const hp = Math.max(60, Math.floor(80 + p * 0.9));
  return {id:card.id,name:card.name||"CARD",rarity:card.rarity||"COMMON",type:card.type||"normal",level:card.level||1,power:p,maxHp:hp,hp};
}

function publicState(room){
  return {
    roomId:room.id,
    turn:room.turn,
    playerStates:{
      A:{activeIndex:room.players.A.activeIndex,team:room.players.A.team.map(f=>({hp:f.hp,maxHp:f.maxHp}))},
      B:{activeIndex:room.players.B.activeIndex,team:room.players.B.team.map(f=>({hp:f.hp,maxHp:f.maxHp}))}
    }
  };
}

function broadcastBattleState(room,message,winner=null){
  io.to(room.id).emit("battle_state",{...publicState(room),message,winner});
}

function makeRoom(a,b){
  const roomId = "room_" + Date.now() + "_" + Math.random().toString(16).slice(2);
  const room = {
    id:roomId,
    players:{
      A:{socketId:a.socketId,wallet:a.wallet,team:(a.team||[]).slice(0,3).map(makeFighter),activeIndex:0},
      B:{socketId:b.socketId,wallet:b.wallet,team:(b.team||[]).slice(0,3).map(makeFighter),activeIndex:0}
    },
    turn:"A",
    createdAt:Date.now()
  };
  rooms.set(roomId,room);
  io.sockets.sockets.get(a.socketId)?.join(roomId);
  io.sockets.sockets.get(b.socketId)?.join(roomId);
  io.to(a.socketId).emit("match_found",{roomId,side:"A",opponentWallet:b.wallet,opponentTeam:b.team||[]});
  io.to(b.socketId).emit("match_found",{roomId,side:"B",opponentWallet:a.wallet,opponentTeam:a.team||[]});
  setTimeout(()=>broadcastBattleState(room,"PvP match started!"),300);
  console.log("Match:",a.wallet,"vs",b.wallet);
}

function effectiveness(atk,def){
  const strong={water:"fire",fire:"grass",grass:"water",elec:"water"};
  const weak={fire:"water",water:"grass",grass:"fire",elec:"grass"};
  if(strong[atk]===def) return 2;
  if(weak[atk]===def) return 0.5;
  return 1;
}
function nextAliveIndex(team,from=0){
  for(let i=from;i<team.length;i++) if(team[i].hp>0) return i;
  for(let i=0;i<team.length;i++) if(team[i].hp>0) return i;
  return -1;
}
function sideByWallet(room,wallet){
  if(room.players.A.wallet===wallet) return "A";
  if(room.players.B.wallet===wallet) return "B";
  return null;
}
function handleAttack(room,side,attack){
  if(room.turn!==side) return {error:"Not your turn."};
  const otherSide = side==="A" ? "B" : "A";
  const attackerPlayer = room.players[side];
  const defenderPlayer = room.players[otherSide];
  const attacker = attackerPlayer.team[attackerPlayer.activeIndex];
  const defender = defenderPlayer.team[defenderPlayer.activeIndex];
  if(!attacker || !defender || attacker.hp<=0) return {error:"Invalid fighter."};

  const atkType = attack?.type || attacker.type;
  const atkPower = Number(attack?.power || Math.max(10, attacker.power*0.25));
  const dmg = Math.max(1, Math.floor(atkPower * effectiveness(atkType, defender.type) * (0.9 + Math.random()*0.2)));
  defender.hp = Math.max(0, defender.hp - dmg);

  let message = `${attacker.name} used ${attack?.name || "ATTACK"}! -${dmg} HP`;
  if(defender.hp<=0){
    const next = nextAliveIndex(defenderPlayer.team, defenderPlayer.activeIndex+1);
    if(next===-1) return {winner:side,message:`${attacker.name} wins the battle!`};
    defenderPlayer.activeIndex = next;
    message += ` ${defender.name} fainted!`;
  }
  room.turn = otherSide;
  return {message};
}

io.on("connection",(socket)=>{
  io.emit("online_count", io.engine.clientsCount);
  console.log("Connected", socket.id);

  socket.on("join_matchmaking", async(data)=>{
    try{
      const wallet = String(data.wallet || "");
      if(!wallet) return socket.emit("match_error",{message:"Wallet missing."});
      const balance = await getCardsBalance(wallet);
      if(balance < MIN_BALANCE) return socket.emit("match_error",{message:`Need at least ${MIN_BALANCE} $CARDS to play.`});

      queue = queue.filter(p=>p.socketId!==socket.id && p.wallet!==wallet);
      const player = {socketId:socket.id,wallet,balance,team:Array.isArray(data.team)?data.team.slice(0,3):[]};
      const opponentIndex = queue.findIndex(p=>p.wallet!==wallet);
      if(opponentIndex>=0){
        const opponent = queue.splice(opponentIndex,1)[0];
        makeRoom(opponent,player);
      }else{
        queue.push(player);
        socket.emit("match_waiting",{message:"Waiting for another $CARDS holder..."});
      }
    }catch(e){
      console.error(e);
      socket.emit("match_error",{message:"Server failed to verify holder."});
    }
  });

  socket.on("player_action",(data)=>{
    const room = rooms.get(data.roomId);
    if(!room) return socket.emit("match_error",{message:"Room not found."});
    const side = sideByWallet(room,data.wallet);
    if(!side) return socket.emit("match_error",{message:"Wallet not in room."});
    if(data.type==="attack"){
      const result = handleAttack(room,side,data.attack||{});
      if(result.error) return socket.emit("match_error",{message:result.error});
      if(result.winner){
        broadcastBattleState(room,result.message,result.winner);
        rooms.delete(room.id);
      }else{
        broadcastBattleState(room,result.message);
      }
    }
  });

  socket.on("disconnect",()=>{
    queue = queue.filter(p=>p.socketId!==socket.id);
    for(const [roomId,room] of rooms.entries()){
      if(room.players.A.socketId===socket.id || room.players.B.socketId===socket.id){
        io.to(roomId).emit("opponent_left");
        rooms.delete(roomId);
      }
    }
    io.emit("online_count", io.engine.clientsCount);
    console.log("Disconnected", socket.id);
  });
});

server.listen(PORT,()=>{
  console.log(`PokeCards REAL PvP server running on http://localhost:${PORT}`);
  console.log(`Holder gate mint MAINNET: ${CARDS_MINT}`);
  console.log(`Minimum balance: ${MIN_BALANCE} $CARDS`);
});
