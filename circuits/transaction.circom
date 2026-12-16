pragma circom 2.1.6;
include "../node_modules/circomlib/circuits/poseidon.circom";
include "../node_modules/circomlib/circuits/bitify.circom";
include "../node_modules/circomlib/circuits/comparators.circom";
include "../node_modules/circomlib/circuits/switcher.circom";

// Nightvault shielded transaction: 2 notes in, 2 notes out, one token.
// note commitment = Poseidon(token, amount, ownerPubkey, blinding)
// ownerPubkey     = Poseidon(privateKey)
// nullifier       = Poseidon(commitment, leafIndex, privateKey)

template MerkleProof(levels) {
    signal input leaf;
    signal input pathElements[levels];
    signal input pathIndices;
    signal output root;
    component bits = Num2Bits(levels);
    bits.in <== pathIndices;
    component sw[levels];
    component h[levels];
    for (var i = 0; i < levels; i++) {
        sw[i] = Switcher();
        sw[i].L <== i == 0 ? leaf : h[i - 1].out;
        sw[i].R <== pathElements[i];
        sw[i].sel <== bits.out[i];
        h[i] = Poseidon(2);
        h[i].inputs[0] <== sw[i].outL;
        h[i].inputs[1] <== sw[i].outR;
    }
    root <== h[levels - 1].out;
}

template Transaction(levels, nIns, nOuts) {
    signal input root;
    signal input publicAmount;
    signal input extDataHash;
    signal input token;
    signal input inputNullifier[nIns];
    signal input outputCommitment[nOuts];

    signal input inAmount[nIns];
    signal input inPrivateKey[nIns];
    signal input inBlinding[nIns];
    signal input inPathIndices[nIns];
    signal input inPathElements[nIns][levels];

    signal input outAmount[nOuts];
    signal input outPubkey[nOuts];
    signal input outBlinding[nOuts];

    component inKey[nIns];
    component inCm[nIns];
    component inNf[nIns];
    component inTree[nIns];
    component inCheck[nIns];
    component inRange[nIns];
    var sumIns = 0;
    for (var i = 0; i < nIns; i++) {
        inKey[i] = Poseidon(1);
        inKey[i].inputs[0] <== inPrivateKey[i];
        inCm[i] = Poseidon(4);
        inCm[i].inputs[0] <== token;
        inCm[i].inputs[1] <== inAmount[i];
        inCm[i].inputs[2] <== inKey[i].out;
        inCm[i].inputs[3] <== inBlinding[i];
        inNf[i] = Poseidon(3);
        inNf[i].inputs[0] <== inCm[i].out;
        inNf[i].inputs[1] <== inPathIndices[i];
        inNf[i].inputs[2] <== inPrivateKey[i];
        inNf[i].out === inputNullifier[i];
        inTree[i] = MerkleProof(levels);
        inTree[i].leaf <== inCm[i].out;
        inTree[i].pathIndices <== inPathIndices[i];
        for (var j = 0; j < levels; j++) inTree[i].pathElements[j] <== inPathElements[i][j];
        // zero-value inputs may use any path
        inCheck[i] = ForceEqualIfEnabled();
        inCheck[i].in[0] <== root;
        inCheck[i].in[1] <== inTree[i].root;
        inCheck[i].enabled <== inAmount[i];
        inRange[i] = Num2Bits(248);
        inRange[i].in <== inAmount[i];
        sumIns += inAmount[i];
    }

    component outCm[nOuts];
    component outRange[nOuts];
    var sumOuts = 0;
    for (var i = 0; i < nOuts; i++) {
        outCm[i] = Poseidon(4);
        outCm[i].inputs[0] <== token;
        outCm[i].inputs[1] <== outAmount[i];
        outCm[i].inputs[2] <== outPubkey[i];
        outCm[i].inputs[3] <== outBlinding[i];
        outCm[i].out === outputCommitment[i];
        outRange[i] = Num2Bits(248);
        outRange[i].in <== outAmount[i];
        sumOuts += outAmount[i];
    }

    component same = IsEqual();
    same.in[0] <== inputNullifier[0];
    same.in[1] <== inputNullifier[1];
    same.out === 0;

    sumIns + publicAmount === sumOuts;

    signal extSq;
    extSq <== extDataHash * extDataHash;
}

component main {public [root, publicAmount, extDataHash, token, inputNullifier, outputCommitment]} = Transaction(20, 2, 2);
