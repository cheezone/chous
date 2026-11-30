; Run: z3 test/proofs/scan.smt2
; Each query negates the stated invariant. Each expected result is unsat.
(set-logic ALL)

; Index v4 removes a byte suffix, then appends the replacement bytes.
; Strings here model sequences of bytes (the law also holds for a larger alphabet).
(declare-const prefix String)
(declare-const oldTail String)
(declare-const newTail String)
(define-fun oldName () String (str.++ prefix oldTail))
(push)
(assert (distinct (str.++ (str.substr oldName 0 (- (str.len oldName) (str.len oldTail))) newTail)
                  (str.++ prefix newTail)))
(check-sat)
(pop)

; A project's map selects only a strict descendant and drops exactly one directory prefix.
; The separator is a boundary, so repeated directory names and siblings need no special case.
(declare-const dir String)
(declare-const rel String)
(define-fun path () String (str.++ dir "/" rel))
(push)
(assert (distinct (str.substr path (+ (str.len dir) 1) (str.len path)) rel))
(check-sat)
(pop)

; Applying two inclusive upper bounds to a candidate major is intersection.
(declare-const x Int)
(declare-const h1 Int)
(declare-const h2 Int)
(define-fun min2 ((a Int) (b Int)) Int (ite (< a b) a b))
(push)
(assert (distinct (<= x (min2 h1 h2)) (and (<= x h1) (<= x h2))))
(check-sat)
(pop)
(push)
(assert (distinct (min2 h1 h2) (min2 h2 h1)))
(check-sat)
(pop)

; Mirror thresholds are inclusive and use integer arithmetic.
(declare-const same Int)
(declare-const changed Int)
(assert (>= same 0))
(assert (>= changed 0))
(push)
(assert (distinct (>= (* 2 same) (+ same changed)) (>= same changed)))
(check-sat)
(pop)

; Snapshot count, induction step. An empty map starts at zero; each distinct
; entry either contributes one file or one directory to the already-built map.
(declare-const files Int)
(declare-const directories Int)
(declare-const processed Int)
(declare-const isDir Bool)
(push)
(assert (= processed (+ files directories)))
(assert (distinct (+ processed 1)
                  (+ (+ files (ite isDir 0 1)) (+ directories (ite isDir 1 0)))))
(check-sat)
(pop)

; The full walk replaces two traversals. 0 = neither traversal enters this
; directory, 1 = only the ignore-file walk enters it, 2 = both enter it.
; The root starts at 2. Verify the induction step for arbitrary depths.
(declare-const state Int)
(declare-const skipBoth Bool)
(declare-const hardOnly Bool)
(define-fun nextState () Int (ite (or (= state 0) skipBoth) 0
  (ite (or (= state 1) hardOnly) 1 2)))
(push)
(assert (and (>= state 0) (<= state 2)))
(assert (or (distinct (> nextState 0) (and (> state 0) (not skipBoth)))
            (distinct (= nextState 2) (and (= state 2) (not skipBoth) (not hardOnly)))))
(check-sat)
(pop)

; A bounded source read contains the entire string when the source fits
; strictly below the limit. The digest law requires no assumption about hash collisions.
(declare-const content String)
(declare-const limit Int)
(declare-fun digest (String) String)
(push)
(assert (> limit (str.len content)))
(assert (distinct (digest (str.substr content 0 limit)) (digest content)))
(check-sat)
(pop)

; For a fixed parent directory, distinct relative names designate distinct
; full paths. Counting those files and counting the set of suffixes agree.
(declare-const otherRel String)
(push)
(assert (distinct rel otherRel))
(assert (= (str.++ dir "/" rel) (str.++ dir "/" otherRel)))
(check-sat)
(pop)

; In the leaf-to-root walk, S contains every strict directory ancestor of
; each recorded directory. At a recorded node, adding the remaining ancestors
; leaves membership unchanged for an arbitrary candidate directory.
(declare-fun recorded (String) Bool)
(define-fun ancestor ((a String) (d String)) Bool (str.prefixof (str.++ a "/") d))
(push)
(assert (forall ((a String) (d String))
  (=> (and (recorded d) (ancestor a d)) (recorded a))))
(assert (recorded dir))
(assert (distinct (recorded rel) (or (recorded rel) (ancestor rel dir))))
(check-sat)
(pop)

; Preservation of the premise above. The empty set is ancestor-closed.
; After inserting all the directories on one file's path, take an arbitrary
; directory and one of its ancestors. Old membership uses the old closure;
; new membership uses the transitivity of directory prefixes.
(declare-const fileName String)
(define-fun afterInsert ((name String)) Bool
  (or (recorded name) (ancestor name fileName)))
(push)
(assert (ancestor rel dir))
(assert (=> (recorded dir) (recorded rel)))
(assert (afterInsert dir))
(assert (not (afterInsert rel)))
(check-sat)
(pop)

; A file below both raw limits stays below them after CRLF normalization.
; Measurement can omit the CRLF count unless either raw limit is exceeded.
(declare-const sourceSize Int)
(declare-const sourceLines Int)
(declare-const crlfCount Int)
(declare-const byteLimit Int)
(declare-const lineLimit Int)
(push)
(assert (and (>= crlfCount 0) (<= sourceSize byteLimit) (<= sourceLines lineLimit)))
(assert (or (> (- sourceSize crlfCount) byteLimit) (> sourceLines lineLimit)))
(check-sat)
(pop)

; Advancing past both characters of a matched CRLF cannot skip a second
; CRLF starting inside the first one: the shared byte would be both LF and CR.
(declare-const eolOffset Int)
(define-fun crlf () String (str.++ (str.from_code 13) (str.from_code 10)))
(push)
(assert (>= eolOffset 0))
(assert (= (str.substr content eolOffset 2) crlf))
(assert (= (str.substr content (+ eolOffset 1) 2) crlf))
(check-sat)
(pop)
