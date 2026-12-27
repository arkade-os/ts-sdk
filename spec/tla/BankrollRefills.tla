--------------------------- MODULE BankrollRefills ---------------------------
EXTENDS Integers, FiniteSets

\* Fixture for planElasticVault and quoteElasticPartialFill. One unit represents
\* a million shares. With no settlements the gross value per unit stays one sat.
CONSTANT Fault
Slots == 1..4
Keepers == 1..2
Initial == 100000
Equity == 20000
Requested == 50000
VARIABLES live, locked, cash, supply, version, intent, restarted, paid, status
vars == <<live, locked, cash, supply, version, intent, restarted, paid, status>>
Fill == 0
Expire == -1
Empty == [at |-> -1, move |-> -2]

\* The signed minimum is 49,625 sats. Cancel the common factor before multiplying.
Burn(c) == IF Requested < c THEN Requested ELSE c - 1
Proceeds(n) == n - (3 * n + 399) \div 400
Minimum(n) == (397 * n + 399) \div 400
Fits(c) == LET b == Burn(c)
               required == IF Fault = "floor" THEN (397 * b) \div 400 ELSE Minimum(b)
           IN Proceeds(b) >= required
Movable == IF Fault = "busy" THEN live ELSE live \ locked
CanRefill ==
    \E subset \in SUBSET Movable :
        /\ subset # {}
        /\ Fault # "single" \/ Cardinality(subset) = 1
        /\ Fits(cash + Equity * Cardinality(subset))

\* Only one merge is committed before the next read. An order with no
\* feasible subset waits for expiry and receives all its shares back.
Plan ==
    CASE Fits(cash) -> Fill
      [] CanRefill -> CHOOSE i \in Movable : \A j \in Movable : i <= j
      [] OTHER -> Expire

Init ==
    /\ live = Slots /\ locked \in SUBSET Slots
    /\ cash = Equity /\ supply = Initial /\ version = 0
    /\ intent = [k \in Keepers |-> Empty]
    /\ restarted = FALSE /\ paid = 0 /\ status = "open"

Read ==
    /\ status = "open"
    /\ \E k \in Keepers :
        /\ intent[k] = Empty
        /\ intent' = [intent EXCEPT ![k] = [at |-> version, move |-> Plan]]
    /\ UNCHANGED <<live, locked, cash, supply, version, restarted, paid, status>>

Restart ==
    /\ status = "open" /\ ~restarted
    /\ restarted' = TRUE /\ intent' = [k \in Keepers |-> Empty]
    /\ UNCHANGED <<live, locked, cash, supply, version, paid, status>>

Commit ==
    /\ status = "open"
    /\ \E k \in Keepers :
        LET item == intent[k] IN
        /\ item # Empty
        /\ intent' = [intent EXCEPT ![k] = Empty]
        /\ IF item.at # version /\ Fault # "stale"
           THEN UNCHANGED <<live, cash, supply, version, paid, status>>
           ELSE /\ version' = version + 1
                /\ CASE item.move = Fill ->
                         /\ status' = "paid" /\ supply' = supply - Burn(cash)
                         /\ paid' = Proceeds(Burn(cash)) /\ cash' = cash - paid'
                         /\ UNCHANGED live
                     [] item.move = Expire ->
                         /\ status' = "refunded"
                         /\ UNCHANGED <<live, cash, supply, paid>>
                     [] OTHER ->
                         /\ live' = live \ {item.move} /\ cash' = cash + Equity
                         /\ UNCHANGED <<supply, paid, status>>
    /\ UNCHANGED <<locked, restarted>>

Next == Read \/ Commit \/ Restart
Spec == Init /\ [][Next]_vars /\ WF_vars(Read) /\ WF_vars(Commit)
Booked == cash + Equity * Cardinality(live) + paid = Initial
Carried == locked \subseteq live
Consent == paid >= Minimum(Initial - supply) /\ cash > 0 /\ supply > 0
Outcome ==
    IF Cardinality(locked) <= 2
    THEN <>(status = "paid" /\ paid = 49625 /\ supply = 50000 /\ cash = 10375)
    ELSE <>(status = "refunded" /\ paid = 0 /\ supply = Initial)
=============================================================================
