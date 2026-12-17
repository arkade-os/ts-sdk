--------------------------- MODULE VaultTransitions ---------------------------
EXTENDS Integers, FiniteSets
(* packages/spellbook/src/
   Read, Reserve      vault.ts assertVaultControl, vault-transition.ts composeVaultTransitions
   Submit, Cancel, Lose, ReadIndex    vault-transition.ts advanceVaultSubmission
   Publish            vault-transition.ts assertVaultTransition, elastic-history.ts orderElasticMoves
*)
CONSTANTS Workers, Break
VARIABLES pc, parts, snapshot, head, chain, accepted
vars == <<pc, parts, snapshot, head, chain, accepted>>
W == 1..Workers
Controls == 0..Workers
Plans == {{i}: i \in W} \cup {{0,i}: i \in W} \cup {Controls}
Live == {"reserved", "submitted", "unknown"}
Pending == {"submitted", "unknown"}
Done == {"confirmed", "refused"}
Retired == <<-1,-1>>
Outputs == ((0..Workers) \X Controls) \cup {Retired}

Init ==
    /\ pc = [w \in W |-> "idle"]
    /\ parts = [w \in W |-> {}]
    /\ head = [c \in Controls |-> <<0,c>>]
    /\ chain = head
    /\ snapshot = [w \in W |-> head]
    /\ accepted = {}

Read(w) ==
    /\ pc[w] = "idle"
    /\ \E g \in Plans : parts' = [parts EXCEPT ![w] = g]
    /\ snapshot' = [snapshot EXCEPT ![w] = head]
    /\ pc' = [pc EXCEPT ![w] = "read"]
    /\ UNCHANGED <<chain, head, accepted>>

Fresh(w) == \A c \in parts[w] : head[c] # Retired /\ snapshot[w][c] = head[c]
Available(w) ==
    \A u \in W : pc[u] \in Live /\ ~(Break = "fence" /\ pc[u] = "unknown")
                 => parts[u] \cap parts[w] = {}

Reserve(w) ==
    /\ pc[w] = "read"
    /\ pc' = [pc EXCEPT ![w] = IF (Fresh(w) \/ Break = "stale") /\ Available(w)
                               THEN "reserved" ELSE "refused"]
    /\ UNCHANGED <<snapshot, parts, chain, head, accepted>>

Cancel(w) ==
    /\ pc[w] = "reserved"
    /\ pc' = [pc EXCEPT ![w] = "refused"]
    /\ UNCHANGED <<parts, snapshot, chain, head, accepted>>

NextOutput(w,c) == IF parts[w] = Controls THEN Retired ELSE <<w,c>>

Submit(w) ==
    /\ pc[w] = "reserved"
    /\ Break # "serial" \/ ~(\E u \in W : pc[u] = "unknown")
    /\ pc' = [pc EXCEPT ![w] = "submitted"]
    /\ \E ok \in BOOLEAN :
        /\ accepted' = IF ok THEN accepted \cup {w} ELSE accepted
        /\ chain' = [c \in Controls |-> IF ok /\ c \in parts[w]
                                          THEN NextOutput(w,c) ELSE chain[c]]
    /\ UNCHANGED <<parts, snapshot, head>>

Lose(w) ==
    /\ pc[w] = "submitted"
    /\ pc' = [pc EXCEPT ![w] = "unknown"]
    /\ UNCHANGED <<parts, snapshot, chain, head, accepted>>

Publish(w,c,seen) ==
    CASE c \notin seen \/ w \notin accepted -> head[c]
      [] Break = "alias" /\ 0 \in parts[w] /\ parts[w] # Controls -> <<w,0>>
      [] Break = "retire" /\ parts[w] = Controls -> <<w,c>>
      [] OTHER -> chain[c]

ReadIndex(w) ==
    /\ pc[w] \in Pending
    /\ \E seen \in SUBSET parts[w] :
        /\ seen # {} /\ (seen = parts[w] \/ (Break = "partial" /\ parts[w] # Controls))
        /\ head' = [c \in Controls |-> Publish(w,c,seen)]
    /\ pc' = [pc EXCEPT ![w] = IF w \in accepted /\ ~(Break = "result" /\ pc[w] = "unknown")
                               THEN "confirmed" ELSE "refused"]
    /\ UNCHANGED <<parts, snapshot, chain, accepted>>

Finished == \A w \in W : pc[w] \in Done
Step(w) == Read(w) \/ Reserve(w) \/ Cancel(w) \/ Submit(w) \/ Lose(w) \/ ReadIndex(w)
Next == (\E w \in W : Step(w)) \/ (Finished /\ UNCHANGED vars)
Service(w) == Step(w) /\ (pc[w] # "unknown" \/ Break # "offline")
Spec == Init /\ [][Next]_vars /\ (\A w \in W : WF_vars(Service(w)))

TypeOK ==
    /\ pc \in [W -> Live \cup Done \cup {"idle","read"}]
    /\ parts \in [W -> Plans \cup {{}}] /\ accepted \subseteq W
    /\ head \in [Controls -> Outputs] /\ chain \in [Controls -> Outputs]
    /\ snapshot \in [W -> [Controls -> Outputs]]
Exclusive == \A w,u \in W :
    w # u /\ pc[w] \in Live /\ pc[u] \in Live => parts[w] \cap parts[u] = {}
Current == \A w \in W : pc[w] \in Live => Fresh(w)
Independent == \A w \in W : pc[w] = "reserved" => ENABLED Submit(w)
NoDoubleSpend == \A w,u \in accepted :
    w # u => \A c \in parts[w] \cap parts[u] : snapshot[w][c] # snapshot[u][c]
ConfirmedExactly == \A w \in W : pc[w] \in Done => (pc[w] = "confirmed" <=> w \in accepted)
Unique == \A c,d \in Controls : c # d /\ head[c] # Retired => head[c] # head[d]
Complete == \A c \in Controls :
    head[c] # chain[c] => \E w \in W : pc[w] \in Pending /\ c \in parts[w]
OnlyFullRetirement == (\E w \in accepted : parts[w] = Controls /\ pc[w] = "confirmed")
                      => \A c \in Controls : head[c] = Retired
Finality == <>Finished
=============================================================================
