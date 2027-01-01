import { Model, DataTypes, Optional, Transaction } from 'sequelize';
import sequelize from '../storage/db';
import Robot from './Robot';
import { OutputFormats } from '../constants/output-formats';

interface InterpreterSettings {
  maxConcurrency: number;
  maxRepeats: number;
  debug: boolean;
  formats?: OutputFormats[];
  promptInstructions?: string;
}

interface RunAttributes {
  id: string;
  status: string;
  name: string;
  robotId: string;
  robotMetaId: string;
  startedAt: string;
  finishedAt: string;
  browserId: string;
  interpreterSettings: InterpreterSettings;
  log: string;
  runId: string;
  runByUserId?: string;
  runByScheduleId?: string;
  runByAPI?: boolean;
  runBySDK?: boolean;
  runByMCP?: boolean;
  runByCLI?: boolean;
  serializableOutput: Record<string, any>;
  binaryOutput: Record<string, string>;
  retryCount?: number;
  isPartial?: boolean;
  hasChanges?: boolean;
}

interface RunCreationAttributes extends Optional<RunAttributes, 'id'> { }

class Run extends Model<RunAttributes, RunCreationAttributes> implements RunAttributes {
  public id!: string;
  public status!: string;
  public name!: string;
  public robotId!: string;
  public robotMetaId!: string;
  public startedAt!: string;
  public finishedAt!: string;
  public browserId!: string;
  public interpreterSettings!: InterpreterSettings;
  public log!: string;
  public runId!: string;
  public runByUserId!: string;
  public runByScheduleId!: string;
  public runByAPI!: boolean;
  public runBySDK!: boolean;
  public runByMCP!: boolean;
  public runByCLI!: boolean;
  public serializableOutput!: Record<string, any>;
  public binaryOutput!: Record<string, any>;
  public retryCount!: number;
  public isPartial!: boolean;
  public hasChanges!: boolean;

  // check the state in the write itself, since cancellation can race a worker.
  public async updateIfStatus(
    expected: string | string[],
    changes: Partial<RunAttributes>,
    transaction?: Transaction,
  ): Promise<boolean> {
    const [updated] = await Run.update(changes, {
      where: { id: this.id, browserId: this.browserId, status: expected },
      transaction,
    });
    return updated === 1;
  }
}

Run.init(
  {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
    },
    status: {
      type: DataTypes.STRING(50),
      allowNull: false,
    },
    name: {
      type: DataTypes.STRING(255),
      allowNull: false,
    },
    robotId: {
      type: DataTypes.UUID,
      allowNull: false,
      references: {
        model: Robot,
        key: 'id',
      },
    },
    robotMetaId: {
      type: DataTypes.UUID,
      allowNull: false,
    },
    startedAt: {
      type: DataTypes.STRING(255),
      allowNull: false,
    },
    finishedAt: {
      type: DataTypes.STRING(255),
      allowNull: false,
    },
    browserId: {
      type: DataTypes.UUID,
      allowNull: false,
    },
    interpreterSettings: {
      type: DataTypes.JSONB,
      allowNull: false,
    },
    log: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    runId: {
      type: DataTypes.UUID,
      allowNull: false,
    },
    runByUserId: {
      type: DataTypes.INTEGER,
      allowNull: true,
    },
    runByScheduleId: {
      type: DataTypes.UUID,
      allowNull: true,
    },
    runByAPI: {
      type: DataTypes.BOOLEAN,
      allowNull: true,
    },
    runBySDK: {
      type: DataTypes.BOOLEAN,
      allowNull: true,
    },
    runByMCP: {
      type: DataTypes.BOOLEAN,
      allowNull: true,
    },
    runByCLI: {
      type: DataTypes.BOOLEAN,
      allowNull: true,
    },
    serializableOutput: {
      type: DataTypes.JSONB,
      allowNull: true,
    },
    binaryOutput: {
      type: DataTypes.JSONB,
      allowNull: true,
      defaultValue: {},
    },
    retryCount: {
      type: DataTypes.INTEGER,
      allowNull: true,
      defaultValue: 0,
    },
    isPartial: {
      type: DataTypes.BOOLEAN,
      allowNull: true,
      defaultValue: false,
    },
    hasChanges: {
      type: DataTypes.BOOLEAN,
      allowNull: true,
      defaultValue: false,
    },
  },
  {
    sequelize,
    tableName: 'run',
    timestamps: false,
  }
);

export default Run;