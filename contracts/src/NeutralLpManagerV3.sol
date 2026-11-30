// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// Estrategia LP delta-neutral v3 ("espejo Arcadia", Jose 2026-11-29): misma posición que la espejo (Uniswap v3 WETH/cbBTC,
/// rango estrecho, neutral en ETH y BTC) pero el LP es colateral en Arcadia (cuenta de margen con acreedor = alberca cbBTC),
/// que presta cbBTC contra el 83.3 % del valor del LP (Revert presta USDC contra el 73.6 %).
///  - Pata BTC: la deuda cbBTC de Arcadia cubre el cbBTC del LP más el cbBTC extra E que va como colateral a XLend.
///  - Pata ETH: deuda WETH en Extra Finance XLend (Aave v3) contra colateral USDC (capital) + cbBTC (E).
///  Neto: ETH = LP_WETH − deuda WETH ≈ 0; BTC = LP_cbBTC + E − deuda cbBTC ≈ 0.
///
///  Operación única `rebuild` con flashloan de cbBTC en Morpho (0 %): repaga toda la deuda de Arcadia, saca el NFT y lo
///  rearma según los argumentos (apertura, re-centrado, depósito/comisiones, desapalancamiento parcial o cierre), lo vuelve a
///  depositar y pide en Arcadia el cbBTC para devolver el flash.
///  Traspasos entre los dos lados, en cbBTC (no cambian la exposición):
///  - arcadiaToXlend: pide cbBTC en Arcadia y lo pone de colateral en XLend (sube la salud de XLend).
///  - xlendToArcadia: saca cbBTC de XLend y repaga Arcadia (sube la salud de Arcadia).
///  Solo el dueño opera. Los fondos solo salen al dueño (sweep / removeTo).
interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
}

interface IMorphoFlash {
    function flashLoan(address token, uint256 assets, bytes calldata data) external;
}

/// Pool de Aave v3 (XLend).
interface IPool {
    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
    function withdraw(address asset, uint256 amount, address to) external returns (uint256);
    function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf) external;
    function repay(address asset, uint256 amount, uint256 interestRateMode, address onBehalfOf) external returns (uint256);
}

/// Arcadia: Factory, Account (v3, margen) y LendingPool.
interface IArcadiaFactory {
    function createAccount(uint32 userSalt, uint256 accountVersion, address creditor) external returns (address account);
    function upgradeAccountVersion(address account, uint256 version, bytes32[] calldata proofs) external;
}

interface IArcadiaAccount {
    function deposit(address[] calldata assetAddresses, uint256[] calldata assetIds, uint256[] calldata assetAmounts) external;
    function withdraw(address[] calldata assetAddresses, uint256[] calldata assetIds, uint256[] calldata assetAmounts) external;
}

interface IArcadiaPool {
    function borrow(uint256 amount, address account, address to, bytes3 referrer) external;
    function repay(uint256 amount, address account) external;
    function getOpenPosition(address account) external view returns (uint256);
}

interface INPM {
    struct MintParams {
        address token0;
        address token1;
        uint24 fee;
        int24 tickLower;
        int24 tickUpper;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
        address recipient;
        uint256 deadline;
    }

    struct DecreaseLiquidityParams {
        uint256 tokenId;
        uint128 liquidity;
        uint256 amount0Min;
        uint256 amount1Min;
        uint256 deadline;
    }

    struct CollectParams {
        uint256 tokenId;
        address recipient;
        uint128 amount0Max;
        uint128 amount1Max;
    }

    struct IncreaseLiquidityParams {
        uint256 tokenId;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
        uint256 deadline;
    }

    function increaseLiquidity(IncreaseLiquidityParams calldata)
        external
        payable
        returns (uint128 liquidity, uint256 amount0, uint256 amount1);
    function mint(MintParams calldata) external payable returns (uint256 tokenId, uint128 liquidity, uint256, uint256);
    function decreaseLiquidity(DecreaseLiquidityParams calldata) external payable returns (uint256, uint256);
    function collect(CollectParams calldata) external payable returns (uint256, uint256);
    function positions(uint256)
        external
        view
        returns (uint96, address, address, address, uint24, int24, int24, uint128 liquidity, uint256, uint256, uint128, uint128);
    function safeTransferFrom(address from, address to, uint256 tokenId) external;
    function setApprovalForAll(address operator, bool approved) external;
}

interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata) external payable returns (uint256);
}

contract NeutralLpManagerV3 {
    error Unauthorized();
    error BadCallback();
    error BadToken();
    error InsufficientToRepayFlash(uint256 have, uint256 need);

    event Rebuilt(
        uint256 indexed oldTokenId, uint256 indexed newTokenId, uint256 flash, uint256 arcadiaDebt, uint256 usdcIn, bool closed
    );

    uint256 private constant VARIABLE = 2; // modo de tasa variable de Aave v3
    uint24 private constant USDC_WETH_FEE = 500; // pool WETH/USDC 0.05 % para trimDebt

    address public immutable owner;
    INPM public immutable npm;
    IMorphoFlash public immutable morpho;
    ISwapRouter02 public immutable router;
    IPool public immutable pool; // XLend
    IArcadiaPool public immutable lender; // alberca cbBTC de Arcadia
    IArcadiaFactory public immutable factory; // fábrica de cuentas de Arcadia (también actualiza la versión de la cuenta)
    address public immutable account; // cuenta de margen de Arcadia (dueño: este contrato)
    address public immutable usdc;
    address public immutable token0; // WETH
    address public immutable token1; // cbBTC
    address public immutable debt0; // token de deuda variable de WETH en XLend
    uint24 public immutable poolFee; // pool de la posición (también se usa para reequilibrar)

    bool private inFlash;
    uint256 public tokenId; // NFT depositado en la cuenta de Arcadia (0 = sin posición)

    struct RebuildArgs {
        uint256 usdcIn; // USDC del dueño (transferFrom) → colateral de XLend
        uint256 borrowWeth; // WETH a pedir en XLend
        uint256 withdrawBtc; // cbBTC a sacar del colateral de XLend
        uint256 supplyBtc; // cbBTC a poner de colateral en XLend (sale del flash)
        uint128 removeLiquidity; // liquidez a retirar del NFT actual (se ignora si newRange o close: se retira toda)
        bool newRange; // retira todo el NFT actual y acuña uno nuevo en [tickLower, tickUpper] (apertura: siempre)
        int24 tickLower;
        int24 tickUpper;
        bool sellToken0; // swap opcional: true WETH→cbBTC
        uint256 swapAmountIn; // 0 = sin swap; se limita al saldo
        uint256 swapMinOut;
        bool repayFirst; // desapalancar: lo retirado repaga (WETH → XLend, cbBTC → menos deuda en Arcadia), sin volver a sumarlo
        bool close; // no vuelve a depositar: el WETH repaga XLend y el cbBTC devuelve el flash
        uint256 deadline;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    constructor(
        address _owner,
        address _npm,
        address _morpho,
        address _router,
        address _pool,
        address _factory,
        address _lender,
        address _usdc,
        address _token0,
        address _token1,
        uint24 _poolFee,
        address _debt0,
        uint32 _salt,
        uint256 _accountVersion // versión de la cuenta de margen que la alberca acepta (5 desde 2026-11-30; antes 3)
    ) {
        owner = _owner;
        npm = INPM(_npm);
        morpho = IMorphoFlash(_morpho);
        router = ISwapRouter02(_router);
        pool = IPool(_pool);
        lender = IArcadiaPool(_lender);
        factory = IArcadiaFactory(_factory);
        usdc = _usdc;
        token0 = _token0;
        token1 = _token1;
        poolFee = _poolFee;
        debt0 = _debt0;
        address acct = IArcadiaFactory(_factory).createAccount(_salt, _accountVersion, _lender);
        account = acct;
        INPM(_npm).setApprovalForAll(acct, true); // la cuenta jala el NFT en deposit()
        IERC20(_usdc).approve(_pool, type(uint256).max);
        IERC20(_usdc).approve(_router, type(uint256).max);
        IERC20(_token0).approve(_pool, type(uint256).max);
        IERC20(_token0).approve(_router, type(uint256).max);
        IERC20(_token0).approve(_npm, type(uint256).max);
        IERC20(_token1).approve(_pool, type(uint256).max);
        IERC20(_token1).approve(_router, type(uint256).max);
        IERC20(_token1).approve(_npm, type(uint256).max);
        IERC20(_token1).approve(_morpho, type(uint256).max);
        IERC20(_token1).approve(_lender, type(uint256).max);
    }

    // ------------------------------------------------------------------ dueño

    /// flashAmount (cbBTC) ≥ deuda actual de Arcadia + supplyBtc + cbBTC que pida el LP nuevo. Lo que no se use se pide de menos.
    function rebuild(RebuildArgs calldata a, uint256 flashAmount) external onlyOwner {
        if (a.usdcIn > 0) require(IERC20(usdc).transferFrom(msg.sender, address(this), a.usdcIn), "transferFrom");
        inFlash = true;
        morpho.flashLoan(token1, flashAmount, abi.encode(a));
        inFlash = false;
    }

    /// Cripto subió (deuda WETH crece): pide cbBTC en Arcadia y lo pone de colateral en XLend.
    function arcadiaToXlend(uint256 amount) external onlyOwner {
        lender.borrow(amount, account, address(this), bytes3(0));
        pool.supply(token1, amount, address(this), 0);
    }

    /// ETH/BTC bajó (el LP vale menos en cbBTC): saca cbBTC de XLend y repaga Arcadia.
    function xlendToArcadia(uint256 amount) external onlyOwner {
        pool.withdraw(token1, amount, address(this));
        lender.repay(amount, account);
    }

    /// Retira USDC de XLend, compra WETH (y, si `token` es cbBTC, lo cambia a cbBTC) y repaga esa deuda: WETH en XLend,
    /// cbBTC en Arcadia. Sirve para el polvo del cierre y para cubrir un faltante de cbBTC antes de cerrar.
    function trimDebt(address token, uint256 usdcAmount, uint256 minOut) external onlyOwner {
        if (token != token0 && token != token1) revert BadToken();
        pool.withdraw(usdc, usdcAmount, address(this));
        uint256 got = _swapFee(usdc, token0, USDC_WETH_FEE, usdcAmount, token == token0 ? minOut : 0);
        if (token == token0) {
            _repayWeth();
        } else {
            uint256 b = _swapFee(token0, token1, poolFee, got, minOut);
            uint256 d = lender.getOpenPosition(account);
            lender.repay(b < d ? b : d, account);
        }
    }

    function xlendSupply(address asset, uint256 amount) external onlyOwner {
        pool.supply(asset, amount == 0 ? IERC20(asset).balanceOf(address(this)) : amount, address(this), 0);
    }

    /// amount = type(uint256).max retira todo lo que se pueda de ese activo.
    function xlendWithdraw(address asset, uint256 amount) external onlyOwner {
        pool.withdraw(asset, amount, address(this));
    }

    function xlendRepayWeth() external onlyOwner {
        _repayWeth();
    }

    function arcadiaRepay(uint256 amount) external onlyOwner {
        lender.repay(amount, account);
    }

    /// NFT que ya no está en la cuenta de Arcadia (p. ej. el vacío tras un re-centrado) → dueño.
    function removeTo(uint256 id) external onlyOwner {
        npm.safeTransferFrom(address(this), owner, id);
    }

    /// Actualiza la cuenta de Arcadia a otra versión (solo puede pedirlo el dueño de la cuenta, que es este contrato). El
    /// 2026-11-30 la alberca dejó de prestarle a la versión 3 y el contrato anterior no tenía cómo pedir la actualización.
    function upgradeAccount(uint256 version, bytes32[] calldata proofs) external onlyOwner {
        factory.upgradeAccountVersion(account, version, proofs);
    }

    /// Salida de emergencia: llamada arbitraria del dueño desde este contrato (cambios de protocolo que nadie previó).
    function execute(address target, bytes calldata data) external onlyOwner returns (bytes memory r) {
        bool ok;
        (ok, r) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(r, 32), mload(r))
            }
        }
    }

    function sweep(address token, uint256 amount) external onlyOwner {
        _transfer(token, owner, amount == 0 ? IERC20(token).balanceOf(address(this)) : amount);
    }

    // ------------------------------------------------------------------ flashloan

    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external {
        if (msg.sender != address(morpho) || !inFlash) revert BadCallback();
        _rebuild(assets, abi.decode(data, (RebuildArgs)));
        uint256 bal = IERC20(token1).balanceOf(address(this));
        if (bal < assets) revert InsufficientToRepayFlash(bal, assets);
    }

    function _rebuild(uint256 assets, RebuildArgs memory a) internal {
        uint256 old = tokenId;
        // 1) Arcadia sin deuda y NFT fuera de la cuenta
        uint256 debt = lender.getOpenPosition(account);
        if (debt > 0) lender.repay(debt, account);
        if (old != 0) _accountMove(old, false);
        // 2) XLend: capital nuevo (USDC y cbBTC del flash) y deuda WETH
        if (a.usdcIn > 0) pool.supply(usdc, a.usdcIn, address(this), 0);
        if (a.supplyBtc > 0) pool.supply(token1, a.supplyBtc, address(this), 0); // antes del préstamo: también es colateral
        if (a.borrowWeth > 0) pool.borrow(token0, a.borrowWeth, VARIABLE, 0, address(this));
        // 3) NFT actual: retira liquidez y cobra comisiones
        if (old != 0) {
            (,,,,,,, uint128 liq,,,,) = npm.positions(old);
            uint128 take = (a.newRange || a.close) ? liq : (a.removeLiquidity < liq ? a.removeLiquidity : liq);
            if (take > 0) npm.decreaseLiquidity(INPM.DecreaseLiquidityParams(old, take, 0, 0, a.deadline));
            npm.collect(INPM.CollectParams(old, address(this), type(uint128).max, type(uint128).max));
        }
        // 4) desapalancar / cerrar: el WETH retirado repaga XLend antes de sacar colateral
        if (a.repayFirst || a.close) _repayWeth();
        if (a.withdrawBtc > 0) pool.withdraw(token1, a.withdrawBtc, address(this));
        if (a.swapAmountIn > 0) {
            address tIn = a.sellToken0 ? token0 : token1;
            uint256 bal = IERC20(tIn).balanceOf(address(this));
            uint256 amt = a.swapAmountIn < bal ? a.swapAmountIn : bal;
            if (amt > 0) _swapFee(tIn, a.sellToken0 ? token1 : token0, poolFee, amt, amt == a.swapAmountIn ? a.swapMinOut : 0);
        }
        if (a.close) {
            _repayWeth();
            tokenId = 0;
            emit Rebuilt(old, 0, assets, 0, a.usdcIn, true);
            return;
        }
        // 5) LP: nuevo o el mismo, con todo lo que haya
        uint256 id = old;
        if (old == 0 || a.newRange) {
            (id,,,) = npm.mint(
                INPM.MintParams({
                    token0: token0,
                    token1: token1,
                    fee: poolFee,
                    tickLower: a.tickLower,
                    tickUpper: a.tickUpper,
                    amount0Desired: IERC20(token0).balanceOf(address(this)),
                    amount1Desired: IERC20(token1).balanceOf(address(this)),
                    amount0Min: 0,
                    amount1Min: 0,
                    recipient: address(this),
                    deadline: a.deadline
                })
            );
        } else if (!a.repayFirst) {
            uint256 b0 = IERC20(token0).balanceOf(address(this));
            uint256 b1 = IERC20(token1).balanceOf(address(this));
            if (b0 > 0 || b1 > 0) {
                npm.increaseLiquidity(INPM.IncreaseLiquidityParams(id, b0, b1, 0, 0, a.deadline));
            }
        }
        // 6) NFT de vuelta a Arcadia y cbBTC para devolver el flash
        _accountMove(id, true);
        tokenId = id;
        uint256 have = IERC20(token1).balanceOf(address(this));
        if (have < assets) lender.borrow(assets - have, account, address(this), bytes3(0));
        else if (have > assets) pool.supply(token1, have - assets, address(this), 0); // sobrante: colateral (no cambia el neto)
        _repayWeth();
        emit Rebuilt(old, id, assets, lender.getOpenPosition(account), a.usdcIn, false);
    }

    // ------------------------------------------------------------------ internos

    function _accountMove(uint256 id, bool toAccount) internal {
        address[] memory assets = new address[](1);
        uint256[] memory ids = new uint256[](1);
        uint256[] memory amounts = new uint256[](1);
        assets[0] = address(npm);
        ids[0] = id;
        amounts[0] = 1;
        if (toAccount) IArcadiaAccount(account).deposit(assets, ids, amounts);
        else IArcadiaAccount(account).withdraw(assets, ids, amounts);
    }

    /// WETH sobrante repaga la deuda WETH de XLend (sin pasarse: el exceso se queda en el contrato).
    function _repayWeth() internal {
        uint256 bal = IERC20(token0).balanceOf(address(this));
        uint256 d = IERC20(debt0).balanceOf(address(this));
        uint256 amt = bal < d ? bal : d;
        if (amt > 0) pool.repay(token0, amt, VARIABLE, address(this));
    }

    function _swapFee(address tIn, address tOut, uint24 fee, uint256 amountIn, uint256 minOut) internal returns (uint256) {
        return router.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: tIn,
                tokenOut: tOut,
                fee: fee,
                recipient: address(this),
                amountIn: amountIn,
                amountOutMinimum: minOut,
                sqrtPriceLimitX96: 0
            })
        );
    }

    function onERC721Received(address, address, uint256, bytes calldata) external view returns (bytes4) {
        if (msg.sender != address(npm)) revert Unauthorized();
        return this.onERC721Received.selector;
    }

    function _transfer(address token, address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok, bytes memory r) = token.call(abi.encodeCall(IERC20.transfer, (to, amount)));
        require(ok && (r.length == 0 || abi.decode(r, (bool))), "transfer");
    }
}
