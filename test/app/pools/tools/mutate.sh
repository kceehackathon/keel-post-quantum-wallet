#!/usr/bin/env bash
# P20 mutation runs (manual tool, not a mocha test): apply one mutation to KeelPools / OracleLib, run the pool
# tests, record the failing test titles, restore the file from git. Run from the repository root with a clean tree:
#   bash test/app/pools/tools/mutate.sh      (results in /tmp/p20_mut/summary.txt)
OUT=/tmp/p20_mut
mkdir -p $OUT
export MSYS_NO_PATHCONV=1 # Git Bash would otherwise rewrite arguments that start with "/" (such as "//")
run() {
  name=$1; file=$2; from=$3; to=$4
  # line endings are normalised to LF first (git checkout may write CRLF on Windows)
  node -e "const fs=require('fs');const f=process.argv[1];const s=fs.readFileSync(f,'utf8').replace(/\r\n/g,'\n');const a=process.argv[2],b=process.argv[3];if(!s.includes(a)){console.error('pattern not found');process.exit(2)};fs.writeFileSync(f,s.replace(a,b))" "$file" "$from" "$to" || { echo "== $name: pattern missing" >> $OUT/summary.txt; return; }
  npx hardhat test test/app/pools/core.test.js test/app/pools/oracle.test.js test/app/pools/guards.test.js test/app/pools/lp.test.js > "$OUT/$name.log" 2>&1
  git checkout -- "$file"
  echo "== $name" >> $OUT/summary.txt
  grep -E "passing|failing|pending|^ +[0-9]+\) pools/" -A1 "$OUT/$name.log" | grep -E "passing|failing|pending|pools\." >> $OUT/summary.txt
}
: > $OUT/summary.txt
run swap_output_round_up contracts/app/KeelPools.sol "uint256 sOut = FPM.mulDiv(dOut, RAY2, ilfOut); // credit: down" "uint256 sOut = FPM.mulDivUp(dOut, RAY2, ilfOut); // MUTATED"
run no_band_guard contracts/app/KeelPools.sol "_inBand(t.px.s36, t.px.pO36);" "// MUTATED band removed"
run speed_limit_x2 contracts/app/lib/OracleLib.sol "int256 lnf = (LN_1_1 * int256(dtc))" "int256 lnf = (2 * LN_1_1 * int256(dtc))"
run skip_fee contracts/app/KeelPools.sol $'t.inEff = amountIn * (BPS - pp.feeBps) / BPS;\n        t.proto = amountIn * pp.protocolFeeBps / BPS;' $'t.inEff = amountIn; // MUTATED\n        t.proto = 0;'
echo ALLDONE >> $OUT/summary.txt
