// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title KeelTestToken
/// @notice Plain ERC-20 with a public mint and configurable decimals. TEST ONLY.
contract KeelTestToken is ERC20 {
    uint8 private immutable _DEC;

    /// @param name_ token name.
    /// @param symbol_ token symbol.
    /// @param decimals_ decimals reported.
    constructor(string memory name_, string memory symbol_, uint8 decimals_) ERC20(name_, symbol_) {
        _DEC = decimals_;
    }

    /// @notice Mint without restriction.
    /// @param to recipient.
    /// @param amount amount in base units.
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    /// @notice Decimals chosen at construction.
    /// @return d decimals.
    function decimals() public view override returns (uint8 d) {
        return _DEC;
    }
}

/// @title Decimals6Token
/// @notice A 6-decimal token (USDC-like). TEST ONLY.
contract Decimals6Token is KeelTestToken {
    constructor() KeelTestToken("Six Decimals", "D6", 6) {}
}

/// @title Decimals8Token
/// @notice An 8-decimal token (WBTC-like). TEST ONLY.
contract Decimals8Token is KeelTestToken {
    constructor() KeelTestToken("Eight Decimals", "D8", 8) {}
}

/// @title FeeOnTransferToken
/// @notice Burns 1% of every transfer, so the recipient receives 99%. TEST ONLY.
contract FeeOnTransferToken is KeelTestToken {
    /// @notice Fee in basis points taken from each transfer.
    uint256 public constant FEE_BPS = 100;

    constructor() KeelTestToken("Fee On Transfer", "FOT", 18) {}

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = (value * FEE_BPS) / 10_000;
            super._update(from, address(0), fee);
            super._update(from, to, value - fee);
        } else {
            super._update(from, to, value);
        }
    }
}

/// @title FalseReturnToken
/// @notice transfer and transferFrom return false and move nothing (a token that signals failure by return value). TEST ONLY.
contract FalseReturnToken is KeelTestToken {
    constructor() KeelTestToken("False Return", "FALSE", 18) {}

    /// @notice Always returns false.
    /// @return ok false.
    function transfer(address, uint256) public pure override returns (bool ok) {
        return false;
    }

    /// @notice Always returns false.
    /// @return ok false.
    function transferFrom(address, address, uint256) public pure override returns (bool ok) {
        return false;
    }
}

/// @title NoReturnToken
/// @notice USDT-style token: transfer, transferFrom and approve return no value at all. TEST ONLY.
contract NoReturnToken {
    /// @notice Token name.
    string public constant name = "No Return";
    /// @notice Token symbol.
    string public constant symbol = "NORET";
    /// @notice Token decimals.
    uint8 public constant decimals = 6;
    /// @notice Total supply.
    uint256 public totalSupply;
    /// @notice Balances.
    mapping(address => uint256) public balanceOf;
    /// @notice Allowances.
    mapping(address => mapping(address => uint256)) public allowance;

    /// @notice ERC-20 transfer event.
    event Transfer(address indexed from, address indexed to, uint256 value);
    /// @notice ERC-20 approval event.
    event Approval(address indexed owner, address indexed spender, uint256 value);

    /// @notice Mint without restriction.
    /// @param to recipient.
    /// @param amount amount in base units.
    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    /// @notice Transfer; returns nothing.
    /// @param to recipient.
    /// @param amount amount.
    function transfer(address to, uint256 amount) external {
        _move(msg.sender, to, amount);
    }

    /// @notice Approve; returns nothing.
    /// @param spender spender.
    /// @param amount allowance.
    function approve(address spender, uint256 amount) external {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
    }

    /// @notice Transfer from; returns nothing.
    /// @param from source.
    /// @param to recipient.
    /// @param amount amount.
    function transferFrom(address from, address to, uint256 amount) external {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) {
            require(a >= amount, "allowance");
            allowance[from][msg.sender] = a - amount;
        }
        _move(from, to, amount);
    }

    function _move(address from, address to, uint256 amount) private {
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}

/// @title HookToken
/// @notice After every transfer it calls `hookTarget` with `hookData` (a reentrancy probe, like an ERC-777 hook). The
///         hook runs once per outer transfer (transfers the target makes during the hook do not re-enter it). TEST ONLY.
contract HookToken is KeelTestToken {
    /// @notice Contract called back after each transfer.
    address public hookTarget;
    /// @notice Calldata sent to the target.
    bytes public hookData;
    /// @notice If true, a reverting hook reverts the transfer; otherwise the failure is recorded and ignored.
    bool public bubbleRevert;
    /// @notice Number of hook calls made.
    uint256 public hookCalls;
    /// @notice Whether the last hook call succeeded.
    bool public lastHookOk;
    /// @notice Return data of the last hook call.
    bytes public lastHookReturn;

    bool private _inHook;

    constructor() KeelTestToken("Hook Token", "HOOK", 18) {}

    /// @notice Configure the callback.
    /// @param target contract to call after each transfer (address(0) disables).
    /// @param data calldata to send.
    /// @param bubble whether a reverting hook reverts the transfer.
    function setHook(address target, bytes calldata data, bool bubble) external {
        hookTarget = target;
        hookData = data;
        bubbleRevert = bubble;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        address t = hookTarget;
        if (t != address(0) && !_inHook && from != address(0)) {
            _inHook = true;
            // solhint-disable-next-line avoid-low-level-calls
            (bool ok, bytes memory ret) = t.call(hookData);
            _inHook = false;
            hookCalls++;
            lastHookOk = ok;
            lastHookReturn = ret;
            if (!ok && bubbleRevert) {
                assembly ("memory-safe") {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
    }
}
