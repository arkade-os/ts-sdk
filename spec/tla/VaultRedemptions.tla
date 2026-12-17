--------------------------- MODULE VaultRedemptions ---------------------------
EXTENDS Integers
\* Quote, Process and Retry correspond to packages/spellbook/src/vault-queue.ts planVaultRedemptions.
CONSTANTS Count, Break
VARIABLES start, cursor, nav, supply, cash, receipts
vars == <<start, cursor, nav, supply, cash, receipts>>
Orders == 1..Count
Units(i) == IF i = 1 THEN start.first ELSE 2
Minimum(i) == IF i = 1 THEN start.minimum ELSE 0
Expired(i) == i = 1 /\ start.expired
Permits(i) == i # 1 \/ start.partial
Wait(i) == [locked |-> Units(i), burned |-> 0, returned |-> 0, paid |-> 0]
Refund(i) == [locked |-> 0, burned |-> 0, returned |-> Units(i), paid |-> 0]

Init ==
    /\ start \in [nav : {3,7,10}, first : {4,8}, supply : {2*Count+2,2*Count+3,2*Count+6},
                   cash : {0,1,2,3,6,10},
                   minimum : {0,3,5,11}, expired : BOOLEAN, partial : BOOLEAN]
    /\ Units(1) + 2*(Count-1) <= start.supply
    /\ start.cash <= start.nav
    /\ nav = start.nav /\ supply = start.supply /\ cash = start.cash
    /\ cursor = 1 /\ receipts = [i \in Orders |-> Wait(i)]

Quote(i) ==
    LET whole == (Units(i) * nav) \div supply
        cap == (cash * supply) \div nav
        gross == (cap * nav) \div supply
        partial == IF Break = "overburn" \/ (Break = "zero" /\ gross = 0) THEN cap
                   ELSE (gross * supply + nav - 1) \div nav
        burn == IF whole < cash \/ (whole = cash /\ Break # "full") THEN Units(i)
                ELSE IF Permits(i) \/ Break = "consent" THEN partial ELSE 0
        pay == (burn * nav) \div supply
        enough == IF Break = "minimum" THEN pay >= (Minimum(i) * burn) \div Units(i)
                  ELSE pay * Units(i) >= Minimum(i) * burn
    IN CASE Expired(i) -> Refund(i)
         [] burn = 0 \/ (pay = 0 /\ Break # "zero") \/ ~enough -> Wait(i)
         [] OTHER -> [locked |-> 0, burned |-> burn, paid |-> pay,
                      returned |-> IF Break = "remainder" THEN 0 ELSE Units(i) - burn]

Process ==
    /\ cursor \in Orders
    /\ LET q == Quote(cursor) IN
        \* Only inject head-of-line blocking when a later order could be paid.
        /\ Break # "head" \/ cursor # 1 \/ q.locked = 0 \/ Quote(2).paid = 0
        /\ receipts' = [receipts EXCEPT ![cursor] = q]
        /\ nav' = nav - q.paid /\ cash' = cash - q.paid /\ supply' = supply - q.burned
    /\ cursor' = cursor + 1
    /\ UNCHANGED start

Retry ==
    /\ cursor > 1
    /\ LET p == receipts[cursor-1].paid IN
        /\ p > 0 /\ p <= cash
        /\ cash' = IF Break = "replay" THEN cash - p ELSE cash
    /\ UNCHANGED <<start, nav, supply, cursor, receipts>>

Next == Process \/ Retry \/ ((cursor > Count \/ Break = "head") /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Process)
RECURSIVE Total(_,_)
Total(field,k) == IF k = 0 THEN 0 ELSE receipts[k][field] + Total(field,k-1)
TypeOK ==
    /\ cursor \in 1..(Count+1) /\ nav \in Nat /\ supply \in Nat /\ cash \in 0..nav
    /\ receipts \in [Orders -> [locked : Nat, burned : Nat, returned : Nat, paid : Nat]]
Conserved ==
    /\ nav + Total("paid",Count) = start.nav
    /\ cash + Total("paid",Count) = start.cash
    /\ supply + Total("burned",Count) = start.supply
Owners == \A i \in Orders :
    LET r == receipts[i] IN r.locked + r.returned + r.burned = Units(i)
Consent == \A i \in Orders : receipts[i].burned \in {0,Units(i)} \/ Permits(i)
Limit == \A i \in Orders : receipts[i].paid * Units(i) >= Minimum(i) * receipts[i].burned
Terms == \A i \in 1..(cursor-1) :
    LET r == receipts[i] IN
    IF Expired(i) THEN r = Refund(i) ELSE IF r.burned = 0 THEN r = Wait(i)
    ELSE r.locked = 0 /\ r.paid > 0
Price == \A i \in 1..(cursor-1) :
    LET r == receipts[i]
        n == start.nav - Total("paid",i-1)
        s == start.supply - Total("burned",i-1)
        c == start.cash - Total("paid",i-1)
    IN /\ s > 0 /\ r.paid * s <= r.burned * n /\ r.burned * n < (r.paid+1) * s
       /\ ~Expired(i) /\ Units(i) * n >= s /\ Units(i) * n < (c+1) * s
          /\ Units(i) * n >= Minimum(i) * s => r.burned = Units(i)
       /\ r.burned \notin {0,Units(i)} =>
          /\ Units(i) * n >= (c+1) * s
          /\ r.burned * n <= c * s /\ (r.burned-1) * n < r.paid * s
          /\ \A q \in 1..Units(i) : q * n <= c * s => q * n < (r.paid+1) * s
Drained == <> (cursor > Count)
Independent == (cursor = 1 /\ Quote(1).burned = 0 /\ Quote(2).paid > 0) ~> (receipts[2].paid > 0)
=============================================================================
