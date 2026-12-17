------------------------------ MODULE VaultClaims ------------------------------
EXTENDS Integers
(* packages/spellbook/
   Fill  src/token-vault.ts quoteVaultDeposit, quoteVaultWithdrawal
         src/elastic-vault.ts quoteElasticLiquidityOrder
         src/vault.ts vaultBalance, vaultProRata, quoteReserveRedemption, assertVaultSupply
   Renew, Refund  lib/beacon_elastic_liquidity.ark renew, refund
*)
CONSTANTS Delay, Break
VARIABLES req, nav, locked, window, now, deadline, renewed, status, result
vars == <<req, nav, locked, window, now, deadline, renewed, status, result>>
Supply == 10
Order(k,n,m,d,r) == [kind |-> k, amount |-> n, minimum |-> m, debt |-> d, reserve |-> r]
Orders ==
    {Order("mint", n, 1, 0, 0) : n \in {1,2500}} \cup
    {Order(k, n, m, 0, 0) : k \in {"cash","standard"}, n \in {3,10}, m \in {1,2500}} \cup
    {Order(k, n, 0, d, 0) : k \in {"senior","capital"}, n \in {3,10}, d \in {7000,11000}} \cup
    {Order("income", n, 1, 0, r) : n \in {3,10}, r \in {1000,5000,11000}}
Coin == req.kind \in {"mint","cash","standard"}
Income == req.kind = "income"
Mint == req.kind = "mint"
Final == req.amount = Supply
Pending == status = "pending"
Empty == [balance |-> 0, supply |-> 0, units |-> 0, paid |-> 0, fee |-> 0, returned |-> 0]

Init ==
    /\ req \in Orders
    /\ nav \in (IF Income THEN {2,10003} ELSE {10003})
    /\ locked \in (IF Coin THEN {0,2000} ELSE {0})
    /\ window = FALSE /\ now = 0 /\ deadline = Delay /\ renewed = FALSE
    /\ status = "pending" /\ result = Empty

Settle ==
    /\ Pending /\ locked > 0
    /\ locked' = 0 /\ nav' \in {8003,12003}
    /\ UNCHANGED <<req, window, now, deadline, renewed, status, result>>

Open ==
    /\ Pending /\ Income /\ ~window
    /\ window' = TRUE
    /\ UNCHANGED <<req, nav, locked, now, deadline, renewed, status, result>>

Tick ==
    /\ Pending /\ Coin /\ now < deadline
    /\ now' = now + 1
    /\ UNCHANGED <<req, nav, locked, window, deadline, renewed, status, result>>

Renew ==
    /\ Pending /\ Coin /\ ~renewed
    /\ renewed' = TRUE
    /\ deadline' = IF Break = "terms" THEN deadline + 1 ELSE deadline
    /\ UNCHANGED <<req, nav, locked, window, now, status, result>>

Basis ==
    CASE req.kind = "capital" -> IF Break = "priority" THEN nav
                                 ELSE IF nav > req.debt THEN nav - req.debt ELSE 0
      [] req.kind = "senior" -> IF nav < req.debt THEN nav ELSE req.debt
      [] req.kind = "cash" /\ Break # "basis" -> nav - locked
      [] OTHER -> nav
Gross == (req.amount * Basis) \div Supply
Fee == IF Mint THEN (req.amount * 50 + 9999) \div 10000
       ELSE IF Coin /\ (~Final \/ Break = "last") THEN (Gross * 75 + 9999) \div 10000 ELSE 0
Credit == IF Mint THEN ((req.amount - Fee) * Supply) \div nav ELSE Gross - Fee
Delta == IF Mint THEN Credit ELSE -req.amount
Allowed ==
    /\ Credit >= req.minimum \/ (Credit > 0 /\ Break = "minimum")
    /\ Coin => /\ now < deadline
               /\ (req.kind = "cash" /\ ~Final) \/ (req.kind # "cash" /\ locked = 0)
                   \/ Break = "consent"
    /\ Income => /\ window \/ Break = "window"
                 /\ Credit <= req.reserve \/ Break = "reserve"

Fill ==
    /\ Pending /\ Allowed
    /\ status' = "filled"
    /\ result' = [balance |-> IF Mint THEN nav + req.amount ELSE nav - Credit,
                  supply |-> Supply + Delta, units |-> IF Break = "supply" THEN 0 ELSE Delta,
                  paid |-> IF Mint THEN 0 ELSE Credit, fee |-> Fee, returned |-> 0]
    /\ UNCHANGED <<req, nav, locked, window, now, deadline, renewed>>

Refund ==
    /\ Pending /\ Coin /\ (now >= deadline \/ Break = "expiry")
    /\ status' = "refunded"
    /\ result' = [Empty EXCEPT !.returned = req.amount]
    /\ UNCHANGED <<req, nav, locked, window, now, deadline, renewed>>

Refuse ==
    /\ Pending /\ ~Coin /\ ~Allowed
    /\ status' = "refused"
    /\ UNCHANGED <<req, nav, locked, window, now, deadline, renewed, result>>

Step == Settle \/ Open \/ Tick \/ Renew \/ Fill \/ Refund \/ Refuse
Next == Step \/ (~Pending /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Step)

Filled == status = "filled"
Floor(q,n,d) == q * d <= n /\ (q + 1) * d > n
TypeOK ==
    /\ req \in Orders /\ nav \in {2,8003,10003,12003} /\ locked \in {0,2000}
    /\ window \in BOOLEAN /\ renewed \in BOOLEAN /\ now \in 0..Delay
    /\ status \in {"pending","filled","refused","refunded"}
    /\ result.balance \in Nat /\ result.supply \in Nat /\ result.paid \in Nat
Terms == deadline = Delay
Consent == Filled /\ Coin =>
    IF req.kind = "cash" THEN ~Final ELSE locked = 0
Window == Filled /\ Income => window
Liquid == Filled /\ Income => result.paid <= req.reserve
SupplyTracks == Filled => result.supply = Supply + result.units
Minimum == Filled => (IF Mint THEN result.units ELSE result.paid) >= req.minimum
RefundExact == status = "refunded" =>
    Coin /\ now >= Delay /\ result.returned = req.amount /\ result.paid = 0 /\ result.units = 0
FinalExit == Filled /\ Coin /\ Final => result.balance = 0 /\ result.supply = 0 /\ result.fee = 0
Priority == Filled /\ req.kind = "capital" =>
    IF nav <= req.debt THEN result.paid = 0
    ELSE Floor(result.paid, (nav - req.debt) * req.amount, Supply)
Senior == Filled /\ req.kind = "senior" =>
    Floor(result.paid, (IF req.debt <= nav THEN req.debt ELSE nav) * req.amount, Supply)
Pricing == Filled =>
    /\ result.balance + result.paid = nav + (IF Mint THEN req.amount ELSE 0)
    /\ Mint => Floor(result.units, (req.amount - result.fee) * Supply, nav)
    /\ Income => Floor(result.paid, nav * req.amount, Supply)
    /\ Coin /\ ~Mint => Floor(result.paid + result.fee, (nav - locked) * req.amount, Supply)
    /\ Coin /\ ~Final => Floor(result.fee, 9999 + (IF Mint THEN 50 * req.amount
                                                ELSE 75 * (result.paid + result.fee)), 10000)
Settled == <>~Pending
==============================================================================
